/**
 * Budget store: applying one renaming rule to past transactions (budget-ou8p). SQL only; every function takes a
 * Queryable and every statement is scoped by budget_id. The rules (which rows, which payee) are in
 * ../domain/rename-apply.ts.
 */
import type { Pool, PoolClient } from 'pg';

import { withTransaction, type Queryable } from '../../core/db';
import { HttpError } from '../../core/validate';
import { rawBankText } from '../../connections';
import type { PayeeRuleMatchType } from '@shared/domain/payee-rule-match';
import { ROW_METADATA_SQL, UNTOUCHED_LEDGER_SQL } from './transfers';

/**
 * The per-budget advisory lock between everything that writes a budget's imported rows in bulk (transaction-scoped): the bank
 * sync (for the budgets of its accounts, in id order, before it locks any row), an apply or revert of a renaming rule, the
 * backfills. All take it `exclusive`, so no two hold row or payee locks in different orders and they cannot deadlock. Two
 * syncs of one budget used to hold it `shared`; they deadlocked on payees both created.
 * An apply or revert also sets a short `lock_timeout` (see `withApplyLockTimeout`).
 */
export async function lockBudgetImportWrites(db: Queryable, budgetIds: readonly string[], mode: 'shared' | 'exclusive'): Promise<void> {
  const fn = mode === 'shared' ? 'pg_advisory_xact_lock_shared' : 'pg_advisory_xact_lock';
  for (const id of [...budgetIds].sort()) {
    await db.query(`SELECT ${fn}(hashtextextended('budget-import-writes:' || $1::text, 0))`, [id]);
  }
}

/** How long an apply or revert waits for a running sync (or a row it holds) before it answers 409 `bank_sync_running`. */
export const APPLY_LOCK_TIMEOUT = '5s';

/** 409: the budget's import lock, or a row a sync holds, was not free in time. Nothing was written; the person can try again. */
export const syncRunning = () => new HttpError(409, 'A bank sync is running for this budget. Try again in a moment.', 'bank_sync_running');

/**
 * `lockBudgetImportWrites`, waiting at most `timeout` and then throwing `syncRunning()`. The limit is for this lock only: what
 * follows in the transaction waits as it did before. Take it before any row lock.
 */
export async function lockBudgetImportWritesWithin(db: Queryable, budgetIds: readonly string[], timeout: '200ms' | '5s' | '45s' | '5min' = APPLY_LOCK_TIMEOUT): Promise<void> {
  await db.query(`SET LOCAL lock_timeout = '${timeout}'`);
  try {
    await lockBudgetImportWrites(db, budgetIds, 'exclusive');
  } catch (err) {
    throw (err as { code?: string }).code === '55P03' ? syncRunning() : err;
  }
  await db.query('SET LOCAL lock_timeout TO DEFAULT');
}

/** `withTransaction` that starts by taking the budget's import lock (`lockBudgetImportWritesWithin`). */
export function withImportLock<T>(db: Pool, budgetId: string, body: (client: PoolClient) => Promise<T>, timeout: '5s' | '45s' = APPLY_LOCK_TIMEOUT): Promise<T> {
  return withTransaction(db, async (client) => {
    await lockBudgetImportWritesWithin(client, [budgetId], timeout);
    return body(client);
  });
}

/** Run an apply or a revert body with a short lock_timeout; a timeout (SQLSTATE 55P03) becomes `onTimeout()`'s error. */
export async function withApplyLockTimeout<T>(db: Queryable, body: () => Promise<T>, onTimeout: () => Error): Promise<T> {
  await db.query(`SET LOCAL lock_timeout = '${APPLY_LOCK_TIMEOUT}'`);
  try {
    return await body();
  } catch (err) {
    if ((err as { code?: string }).code === '55P03') throw onTimeout();
    throw err;
  }
}

/** A bank-imported row an apply may look at, with the facts "untouched", "transfer" and the matcher's bank rules need. */
export interface ApplyRow {
  id: string;
  account_id: string;
  date: string;
  /** Signed milliunits. */
  amount: number;
  payee_id: string | null;
  payee_name: string | null;
  /**
   * The text the bank sent, or null when it is not known: a synced row's text comes from what the last sync recorded or the
   * stored provider object (`rawBankText`), a statement row's from its import text. Never the import name of a synced row: rows
   * stored before renaming rules assigned their payee hold the rewritten name there.
   */
  bank_text: string | null;
  /** The row's original data payee metadata rules match: a synced row's provider object, a statement row's parsed row; or null. */
  metadata: unknown;
  /** The person picked the payee in an import screen (the stored import names differ). */
  chosen: boolean;
  category_id: string | null;
  memo: string | null;
  cleared: 'cleared' | 'uncleared' | 'reconciled';
  /** The row is a transfer already: linked, pointing at an account, or holding a transfer payee. */
  transfer: boolean;
  /** The matcher's "as imported" test (payee still as imported). */
  untouched_ledger: boolean;
  has_shadow: boolean;
  shadow_blocked: boolean | null;
  shadow_payload: { date?: string; amount?: number; memo?: string; payee?: string } | null;
  hint_account_id: string | null;
}

/**
 * SQL for JavaScript's `String.prototype.trim` (what the adapters and the importers trim a text with): tab, newline, vertical
 * tab, form feed, carriage return, space, no-break space, the other Unicode space separators, the line and paragraph separators
 * and the byte order mark. `btrim` removes plain spaces only, so a text with a tab or NBSP at an end would be missed.
 */
const JS_SPACE = '[\\t\\n\\v\\f\\r \\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000\\ufeff]';
export const jsTrim = (expr: string): string => `regexp_replace(${expr}, '^${JS_SPACE}+|${JS_SPACE}+$', '', 'g')`;

/**
 * The columns a row's bank text is read from, over `transactions t` and its sync shadow `connection_transactions cs`
 * (`bankTextOf` turns them into the text). ONE reading for the rule apply and the transfer suggestions, so the text a
 * renaming rule is checked against and the text a transfer source is grouped by are the same text.
 */
const BANK_TEXT_COLUMNS = `${jsTrim("COALESCE(t.import_payee_name_original, t.import_payee_name, '')")} AS statement_text,
            cs.bank_text AS bank_text_recorded, cs.raw_payload->'description' AS raw_description,
            (cs.transaction_id IS NOT NULL) AS has_shadow`;

interface BankTextColumns {
  statement_text: string;
  bank_text_recorded: string | null;
  raw_description: unknown;
  has_shadow: boolean;
}

/**
 * The text the bank sent for a row, or null when it is not known: a synced row's text is the one the bank sent (the
 * stored provider object read by the adapter's own expression, else what the last sync recorded); a statement row has only
 * its import text. Never guessed, and never the import name of a synced row (rows stored before renaming rules assigned
 * their payee hold the rewritten name there).
 */
function bankTextOf(row: BankTextColumns): string | null {
  if (row.has_shadow) return (rawBankText({ description: row.raw_description }) || null) ?? row.bank_text_recorded;
  return row.statement_text === '' ? null : row.statement_text;
}

/** The bank text of each of these rows of the budget (see `bankTextOf`); ids not found are absent. */
export async function listBankTexts(db: Queryable, budgetId: string, ids: readonly string[]): Promise<Map<string, string | null>> {
  if (ids.length === 0) return new Map();
  const res = await db.query<BankTextColumns & { id: string }>(
    `SELECT t.id, ${BANK_TEXT_COLUMNS}
       FROM transactions t LEFT JOIN connection_transactions cs ON cs.transaction_id = t.id
      WHERE t.budget_id = $1 AND t.id = ANY($2::text[])`,
    [budgetId, ids],
  );
  return new Map(res.rows.map((r) => [r.id, bankTextOf(r)]));
}

type ApplyRowSql = Omit<ApplyRow, 'bank_text' | 'has_shadow'> & BankTextColumns;

/**
 * The live bank-imported rows of open accounts of the budget whose stored text could be matched by `rule`, newest first, plus the
 * synced rows whose text is not known (they are counted, not matched). The match is made in SQL on the same text the caller uses
 * (the stored provider object's description, else the recorded one; a statement row's import text), lower-cased as
 * `normalizeRuleText` does; it is only a PREFILTER (the caller still decides which rule wins). A pattern with a non-ASCII
 * character is not prefiltered (lower() is locale dependent in SQL), so such a rule reads every imported row, as a metadata rule
 * does (it is judged on each row's original data in the caller). `lock`: lock
 * exactly the rows read (an apply), so a concurrent edit waits for it.
 */
export async function listApplyRows(db: Queryable, budgetId: string, rule: { match_type: PayeeRuleMatchType; condition: string }, lock = false): Promise<ApplyRow[]> {
  const text = `COALESCE(CASE WHEN jsonb_typeof(cs.raw_payload->'description') = 'string' THEN NULLIF(${jsTrim("cs.raw_payload->>'description'")}, '') END, cs.bank_text)`;
  const textSql = `CASE WHEN cs.transaction_id IS NOT NULL THEN ${text} ELSE NULLIF(${jsTrim("COALESCE(t.import_payee_name_original, t.import_payee_name, '')")}, '') END`;
  const matchType = rule.match_type;
  const ascii = matchType !== 'metadata' && /^[\x00-\x7f]*$/.test(rule.condition);
  const op = matchType === 'metadata' ? '' : { is: 'lower(X) = lower($2)', contains: 'strpos(lower(X), lower($2)) > 0', starts_with: 'starts_with(lower(X), lower($2))', ends_with: 'right(lower(X), length($2)) = lower($2)' }[matchType].replaceAll('X', () => textSql);
  const prefilter = ascii ? `AND (${textSql} IS NULL OR ${op})` : '';
  const res = await db.query<ApplyRowSql>(
    `SELECT t.id, t.account_id, t.date::text AS date, t.amount, t.payee_id, p.name AS payee_name,
            ${BANK_TEXT_COLUMNS},
            ${ROW_METADATA_SQL} AS metadata,
            (t.import_payee_name IS NOT NULL AND t.import_payee_name_original IS NOT NULL
              AND t.import_payee_name <> t.import_payee_name_original) AS chosen,
            t.category_id, t.memo, t.cleared,
            (t.transfer_account_id IS NOT NULL OR t.transfer_transaction_id IS NOT NULL OR p.transfer_account_id IS NOT NULL) AS transfer,
            ${UNTOUCHED_LEDGER_SQL} AS untouched_ledger,
            cs.blocked AS shadow_blocked, cs.last_synced_payload AS shadow_payload,
            h.account_id AS hint_account_id
       FROM transactions t
       JOIN accounts a ON a.id = t.account_id
       LEFT JOIN payees p ON p.id = t.payee_id
       LEFT JOIN connection_transactions cs ON cs.transaction_id = t.id
       LEFT JOIN transfer_hints h ON h.transaction_id = t.id
      WHERE t.budget_id = $1 AND NOT t.deleted AND NOT t.upcoming AND NOT a.deleted AND NOT a.closed
        AND t.import_id IS NOT NULL
        ${prefilter}
      ORDER BY t.date DESC, t.id
      ${lock ? 'FOR UPDATE OF t' : ''}`,
    ascii ? [budgetId, rule.condition] : [budgetId],
  );
  return res.rows.map(({ statement_text, bank_text_recorded, raw_description, ...row }) => ({
    ...row,
    bank_text: bankTextOf({ statement_text, bank_text_recorded, raw_description, has_shadow: row.has_shadow }),
  }));
}

/** The facts of an account the matcher's bank rules judge a pair by. */
export interface AccountSideRow {
  id: string;
  kind: 'cash' | 'card' | 'other';
  checking: boolean;
  institution: string | null;
  connection_id: string | null;
}

/** Every live account of the budget, in the candidate shape the matcher judges (same kind / bank derivation as its loader). */
export async function listAccountSides(db: Queryable, budgetId: string): Promise<AccountSideRow[]> {
  const res = await db.query<AccountSideRow>(
    `SELECT a.id,
            CASE WHEN a.type = 'creditCard' OR a.account_group = 'CREDIT' THEN 'card'
                 WHEN a.type IN ('checking','savings','cash') THEN 'cash' ELSE 'other' END AS kind,
            (a.type = 'checking') AS checking,
            COALESCE(NULLIF(btrim(a.institution), ''), c.institution) AS institution, a.connection_id
       FROM accounts a LEFT JOIN connections c ON c.id = a.connection_id
      WHERE a.budget_id = $1 AND NOT a.deleted`,
    [budgetId],
  );
  return res.rows;
}

/** Set the payee of rows (`pairs`: transaction id and payee id or null) and keep their sync shadow in step. Returns rows written. */
export async function setRowPayees(
  db: Queryable,
  budgetId: string,
  pairs: readonly { id: string; payeeId: string | null }[],
  includeDeleted = false,
): Promise<number> {
  if (pairs.length === 0) return 0;
  const ids = pairs.map((p) => p.id);
  const res = await db.query(
    `UPDATE transactions t SET payee_id = v.payee_id
       FROM unnest($2::text[], $3::text[]) AS v(id, payee_id)
      WHERE t.id = v.id AND t.budget_id = $1 AND ($4::boolean OR NOT t.deleted)`,
    [budgetId, ids, pairs.map((p) => p.payeeId), includeDeleted],
  );
  // A synced row's shadow keeps saying what the last sync wrote: its payee follows, so the next sync sees an unedited row.
  await db.query(
    `UPDATE connection_transactions cs
        SET last_synced_payload = jsonb_set(cs.last_synced_payload, '{payee}', to_jsonb(COALESCE(p.name, ''))),
            synced_payee_name = COALESCE(p.name, '')
       FROM transactions t LEFT JOIN payees p ON p.id = t.payee_id
      WHERE cs.transaction_id = ANY($2) AND cs.budget_id = $1 AND t.id = cs.transaction_id AND t.budget_id = $1`,
    [budgetId, ids],
  );
  return res.rowCount ?? 0;
}

/** A row as a revert finds it now. */
export interface CurrentRow {
  id: string;
  account_id: string;
  payee_id: string | null;
  hint_account_id: string | null;
  has_shadow: boolean;
  shadow_blocked: boolean | null;
  shadow_payee: string | null;
  payee_name: string | null;
  /** Reconciled, linked or pointing at an account: a person or the matcher made it something an apply would never touch. */
  frozen: boolean;
}

/** Live rows of the budget among `ids` in open accounts, locked. */
export async function lockRows(db: Queryable, budgetId: string, ids: readonly string[]): Promise<CurrentRow[]> {
  if (ids.length === 0) return [];
  const res = await db.query<CurrentRow>(
    `SELECT t.id, t.account_id, t.payee_id, h.account_id AS hint_account_id, (cs.transaction_id IS NOT NULL) AS has_shadow,
            cs.blocked AS shadow_blocked, cs.last_synced_payload->>'payee' AS shadow_payee, p.name AS payee_name,
            (t.cleared = 'reconciled' OR t.transfer_account_id IS NOT NULL OR t.transfer_transaction_id IS NOT NULL OR p.transfer_account_id IS NOT NULL) AS frozen
       FROM transactions t
       JOIN accounts a ON a.id = t.account_id
       LEFT JOIN payees p ON p.id = t.payee_id
       LEFT JOIN connection_transactions cs ON cs.transaction_id = t.id
       LEFT JOIN transfer_hints h ON h.transaction_id = t.id
      WHERE t.budget_id = $1 AND t.id = ANY($2) AND NOT t.deleted AND NOT t.upcoming AND NOT a.deleted AND NOT a.closed
      FOR UPDATE OF t`,
    [budgetId, ids],
  );
  return res.rows;
}

/** Ids among `ids` that are live ORDINARY payees of the budget (a transfer payee is never put back on a row). */
export async function livePayeeIds(db: Queryable, budgetId: string, ids: readonly string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const res = await db.query<{ id: string }>(
    'SELECT id FROM payees WHERE budget_id = $1 AND id = ANY($2) AND deleted = false AND transfer_account_id IS NULL',
    [budgetId, ids],
  );
  return new Set(res.rows.map((r) => r.id));
}

/** Ids among `ids` that are live, open accounts of the budget. */
export async function liveAccountIds(db: Queryable, budgetId: string, ids: readonly string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const res = await db.query<{ id: string }>('SELECT id FROM accounts WHERE budget_id = $1 AND id = ANY($2) AND NOT deleted AND NOT closed', [budgetId, ids]);
  return new Set(res.rows.map((r) => r.id));
}

// ---- the record of an apply (rename_rule_applies / rename_rule_apply_rows, 0122) -------------------------------------------

export interface AppliedRowRecord {
  transaction_id: string;
  previous_payee_id: string | null;
  payee_id: string | null;
  previous_hint_account_id: string | null;
  hint_account_id: string | null;
}

export async function insertApply(db: Queryable, budgetId: string, ruleId: string, userId: string | null): Promise<string> {
  const res = await db.query<{ id: string }>('INSERT INTO rename_rule_applies (budget_id, rule_id, user_id) VALUES ($1, $2, $3) RETURNING id', [budgetId, ruleId, userId]);
  return res.rows[0]!.id;
}

export async function insertApplyRows(db: Queryable, budgetId: string, applyId: string, rows: readonly AppliedRowRecord[]): Promise<void> {
  if (rows.length === 0) return;
  await db.query(
    `INSERT INTO rename_rule_apply_rows (apply_id, transaction_id, budget_id, previous_payee_id, payee_id, previous_hint_account_id, hint_account_id)
     SELECT $1, v.transaction_id, $2, v.previous_payee_id, v.payee_id, v.previous_hint_account_id, v.hint_account_id
       FROM unnest($3::text[], $4::text[], $5::text[], $6::text[], $7::text[]) AS v(transaction_id, previous_payee_id, payee_id, previous_hint_account_id, hint_account_id)`,
    [
      applyId,
      budgetId,
      rows.map((r) => r.transaction_id),
      rows.map((r) => r.previous_payee_id),
      rows.map((r) => r.payee_id),
      rows.map((r) => r.previous_hint_account_id),
      rows.map((r) => r.hint_account_id),
    ],
  );
}

/** An apply of the budget, locked, with when it was reverted; undefined for another budget's or an unknown id. */
export async function lockApply(db: Queryable, budgetId: string, applyId: string): Promise<{ id: string; reverted: boolean } | undefined> {
  const res = await db.query<{ id: string; reverted: boolean }>(
    'SELECT id, reverted_at IS NOT NULL AS reverted FROM rename_rule_applies WHERE id = $1 AND budget_id = $2 FOR UPDATE',
    [applyId, budgetId],
  );
  return res.rows[0];
}

export async function listApplyRecordRows(db: Queryable, budgetId: string, applyId: string): Promise<AppliedRowRecord[]> {
  const res = await db.query<AppliedRowRecord>(
    `SELECT transaction_id, previous_payee_id, payee_id, previous_hint_account_id, hint_account_id
       FROM rename_rule_apply_rows WHERE apply_id = $1 AND budget_id = $2 ORDER BY transaction_id`,
    [applyId, budgetId],
  );
  return res.rows;
}

export async function markApplyReverted(db: Queryable, budgetId: string, applyId: string): Promise<void> {
  await db.query('UPDATE rename_rule_applies SET reverted_at = now() WHERE id = $1 AND budget_id = $2', [applyId, budgetId]);
}
