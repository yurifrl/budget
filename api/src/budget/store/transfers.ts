/**
 * Budget store: transfers between own accounts (budget-mit6). SQL only; every
 * function takes a Queryable. Tables: `transfer_marks`, `transfer_links`, the
 * payee transfer-answer columns, plus the transaction columns a link writes.
 */
import { BANK_TIME_SQL } from '../../connections';
import type { Queryable } from '../../core/db';
import type { BankFields } from '@shared/domain/field-rule';
import type { PartyFields } from '@shared/domain/counterparty';
import { MAX_TRANSFER_DAYS_APART, type StoredTransferMark } from '../domain/transfer-matcher';
import { BANK_FIELDS_JOINS, BANK_TEXT_SQL } from './bank-fields';
import { KEPT_PAYEES_CTES, keptPayeeId } from './payee-merge';
import { allRulesSql } from './rename-rules';

/**
 * How far apart the two legs of one transfer may be dated, everywhere the app
 * looks for the other leg: a person's "Other account..." link, the Jev run's
 * candidate rule, the facts it sends and the accept-time re-check. ONE number,
 * because a pair the app finds in one of those places and not in another is a
 * pair it would link and then refuse (or propose and then not find).
 */
export const TRANSFER_PAIR_DAYS = 7;

/** A row the transfer matcher may look at, with names for the review list. */
export interface TransferCandidateSql {
  id: string;
  budget_id: string;
  account_id: string;
  account_name: string;
  kind: 'cash' | 'card' | 'other';
  /** The account type is 'checking' (kind 'cash' also covers savings and cash). */
  checking: boolean;
  on_budget: boolean;
  amount: string;
  date: string;
  category_id: string | null;
  split_count: string;
  transfer_account_id: string | null;
  transfer_transaction_id: string | null;
  payee_id: string | null;
  payee_name: string | null;
  /** The row's live payee carries a transfer answer (`transfer_rule = 'account'`). */
  payee_has_rule: boolean;
  payee_rule_account_id: string | null;
  /** Bank-imported with the bank's payee text (the sync shadow's `blocked` flag is read separately). */
  untouched_ledger: boolean;
  /** As stored: an old `outside` is read by the matcher's `matcherMark` only. */
  mark: StoredTransferMark | null;
  /** The account's bank connection, when linked. */
  connection_id: string | null;
  /** The account's institution label, else its connection's (raw text; see domain/bank-key.ts). */
  institution: string | null;
  /** The account an import's payee text pointed at (`transfer_hints`), until the row is linked. */
  hint_account_id: string | null;
  /** From an import or the bank, whatever changed since. */
  imported: boolean;
  /** The row's sync shadow (see `listImportHints`), folded into the candidate read. */
  hint_present: boolean;
  hint_category: string | null;
  hint_operation_type: string | null;
  hint_bank_time: string | null;
  hint_blocked: boolean;
}

/**
 * Is the row as it was imported (a bank-imported row whose payee the person has not changed)? SQL over `transactions t`, `payees p` (its
 * payee) and `connection_transactions cs` (its sync shadow); the matcher and the rename-rule apply share it.
 */
export const UNTOUCHED_LEDGER_SQL = `
  COALESCE(t.import_id IS NOT NULL
   AND (t.payee_id IS NULL OR p.name IN (t.import_payee_name, t.import_payee_name_original)
        -- the payee a renaming rule assigned at the last sync is as imported, not edited
        OR COALESCE(p.name = cs.synced_payee_name, false)
        -- a STATEMENT row (no sync shadow, and an import key that is not a bank provider's '<provider>:<id>'; a
        -- statement file's own ids such as 'nubank:...' count) whose payee is the one a rule of that payee assigns
        -- for the imported text: 'is' when the text is the payee's name, 'contains' when the text with the pattern
        -- replaced by the payee's name is the payee's name; a 'starts with' / 'ends with' rule-hit row is as imported.
        OR (cs.transaction_id IS NULL AND NOT EXISTS (SELECT 1 FROM connections cn WHERE starts_with(t.import_id, cn.provider || ':')) AND EXISTS (
          SELECT 1 FROM ${allRulesSql('t.budget_id', 't.payee_id')} rr
           WHERE CASE rr.match_type
                   WHEN 'contains' THEN
                     strpos(lower(btrim(COALESCE(t.import_payee_name_original, t.import_payee_name))), lower(rr.condition)) > 0
                     AND btrim(replace(lower(btrim(COALESCE(t.import_payee_name_original, t.import_payee_name))), lower(rr.condition), p.name))
                         IN (t.import_payee_name, t.import_payee_name_original)
                   WHEN 'starts_with' THEN starts_with(lower(btrim(COALESCE(t.import_payee_name_original, t.import_payee_name))), lower(rr.condition))
                   WHEN 'ends_with' THEN right(lower(btrim(COALESCE(t.import_payee_name_original, t.import_payee_name))), length(rr.condition)) = lower(rr.condition)
                   ELSE false
                 END))), false)`;

/** The row's original JSON, for old renaming expressions ONLY (`payeeRuleHolds`); everything else reads `bank-fields.ts`. */
export const ROW_METADATA_SQL = `CASE WHEN cs.transaction_id IS NOT NULL THEN cs.raw_payload ELSE t.metadata END`;

/** The matcher's kind of account `a`. */
export const ACCOUNT_KIND_SQL = `CASE WHEN a.type = 'creditCard' OR a.account_group = 'CREDIT' THEN 'card'
              WHEN a.type IN ('checking','savings','cash') THEN 'cash' ELSE 'other' END`;

const candidateSelect = (source: string) => `
  SELECT t.id, t.budget_id, t.account_id, a.name AS account_name,
         ${ACCOUNT_KIND_SQL} AS kind,
         (a.type = 'checking') AS checking,
         a.on_budget, t.amount::text AS amount, t.date::text AS date,
         t.category_id,
         (SELECT count(*) FROM subtransactions s WHERE s.transaction_id = t.id AND NOT s.deleted)::text AS split_count,
         t.transfer_account_id, t.transfer_transaction_id, t.payee_id, p.name AS payee_name,
         COALESCE(p.budget_id = $1 AND p.transfer_rule = 'account' AND NOT p.deleted, false) AS payee_has_rule,
         p.transfer_rule_account_id AS payee_rule_account_id,
         ${UNTOUCHED_LEDGER_SQL} AS untouched_ledger, (t.import_id IS NOT NULL) AS imported,
         CASE WHEN m.state = 'manual' AND m.released IS NOT NULL AND NOT EXISTS (SELECT 1 FROM transactions lg WHERE lg.id = (m.released->>'by') AND NOT lg.deleted) THEN NULL ELSE m.state END AS mark,
         a.connection_id, COALESCE(NULLIF(btrim(a.institution), ''), c.institution) AS institution,
         CASE WHEN ha.id IS NOT NULL AND NOT ha.deleted THEN h.account_id END AS hint_account_id,
         (cs.transaction_id IS NOT NULL) AS hint_present,
         pt.category AS hint_category,
         pt.operation_type AS hint_operation_type,
         ${BANK_TIME_SQL} AS hint_bank_time,
         COALESCE(cs.blocked, false) AS hint_blocked
  FROM ${source} t
  JOIN accounts a ON a.id = t.account_id
  LEFT JOIN connections c ON c.id = a.connection_id
  LEFT JOIN payees p ON p.id = t.payee_id
  LEFT JOIN transfer_marks m ON m.transaction_id = t.id
  LEFT JOIN transfer_hints h ON h.transaction_id = t.id
  LEFT JOIN accounts ha ON ha.id = h.account_id
  LEFT JOIN connection_transactions cs ON cs.transaction_id = t.id
  LEFT JOIN pluggy_transactions pt ON pt.transaction_id = t.id`;

/**
 * Set-based prefilter to the rows `planTransfers` can act on: considered rows
 * with a structural partner, a transfer rule, or strong bank evidence. Every
 * predicate matches the matcher's `considered`/`structurallyFits` rules; only
 * the handful of kept rows are hydrated with `CANDIDATE_SELECT`.
 *
 * `both_signs`/`in_both` keep the pair check on rows whose absolute amount
 * occurs with both signs, and the partner search then runs against the small
 * `in_both` set instead of the whole considered table.
 */
const CANDIDATE_PREFILTER = `
WITH dismissed AS MATERIALIZED (
  SELECT transaction_id FROM public.transfer_marks
   WHERE budget_id = $1 AND state = 'dismissed'
), hints AS MATERIALIZED (
  SELECT h.transaction_id,
         CASE WHEN ha.id IS NOT NULL AND NOT ha.deleted THEN h.account_id END AS hint_account_id
    FROM public.transfer_hints h
    LEFT JOIN public.accounts ha ON ha.id = h.account_id
   WHERE h.budget_id = $1
), split_tx AS MATERIALIZED (
  SELECT DISTINCT transaction_id FROM public.subtransactions
   WHERE budget_id = $1 AND NOT deleted
), strong_bank AS MATERIALIZED (
  SELECT transaction_id
    FROM public.pluggy_transactions
   WHERE budget_id = $1
     -- The text of pluggy_transactions_transfer_evidence_idx (0015).
     AND (coalesce(category, '') ~* '(same person transfer|credit card payment)'
          OR upper(coalesce(operation_type, '')) LIKE '%PAGAMENTO_FATURA%')
), rule_payees AS MATERIALIZED (
  SELECT p.id FROM public.payees p
   WHERE p.budget_id = $1 AND NOT p.deleted AND p.transfer_rule = 'account'
), considered AS MATERIALIZED (
  SELECT t.id, t.account_id, t.amount, t.date, t.payee_id, COALESCE(t.transfer_account_id, h.hint_account_id) AS hint_account_id,
         CASE WHEN a.type = 'creditCard' OR a.account_group = 'CREDIT' THEN 'card' ELSE 'cash' END AS kind,
         -- A transfer that waits for its other side asks nothing while there is no row for it: only the paired ones keep it.
         (p.id IS NOT NULL AND t.transfer_account_id IS NULL) AS has_rule,
         (t.transfer_account_id IS NULL AND (h.hint_account_id IS NOT NULL OR b.transaction_id IS NOT NULL)) AS strong_evidence
    FROM public.transactions t
    JOIN public.accounts a ON a.id = t.account_id
    LEFT JOIN rule_payees p ON p.id = t.payee_id
    LEFT JOIN dismissed d ON d.transaction_id = t.id
    LEFT JOIN hints h ON h.transaction_id = t.id
    LEFT JOIN strong_bank b ON b.transaction_id = t.id
    LEFT JOIN split_tx s ON s.transaction_id = t.id
   WHERE t.budget_id = $1
     AND NOT t.deleted AND NOT t.upcoming
     AND NOT a.deleted AND NOT a.closed
     AND t.transfer_transaction_id IS NULL
     AND t.category_id IS NULL
     AND a.on_budget
     AND (a.type = 'creditCard' OR a.account_group = 'CREDIT'
          OR a.type IN ('checking','savings','cash'))
     AND t.amount <> 0
     AND d.transaction_id IS NULL
     AND s.transaction_id IS NULL
), both_signs AS (
  SELECT abs(amount) AS amount
    FROM considered
   GROUP BY 1
  HAVING bool_or(amount < 0) AND bool_or(amount > 0)
), in_both AS MATERIALIZED (
  SELECT c.*
    FROM considered c
    JOIN both_signs b ON b.amount = abs(c.amount)
), paired AS (
  SELECT c.id
    FROM in_both c
   WHERE EXISTS (
     SELECT 1
       FROM in_both p
      WHERE p.id <> c.id
        AND p.account_id <> c.account_id
        AND p.amount = -c.amount
        AND abs(p.date - c.date) <= ${MAX_TRANSFER_DAYS_APART}
        AND (
          (c.amount < 0 AND (
            (c.kind = 'cash' AND p.kind IN ('cash','card'))
            OR (c.kind = 'card' AND p.kind = 'card')
          ))
          OR (c.amount > 0 AND (
            (p.kind = 'cash' AND c.kind IN ('cash','card'))
            OR (p.kind = 'card' AND c.kind = 'card')
          ))
        )
        AND (c.hint_account_id IS NULL OR c.hint_account_id = p.account_id)
        AND (p.hint_account_id IS NULL OR p.hint_account_id = c.account_id)
   )
), kept AS (
  SELECT id FROM considered WHERE has_rule OR strong_evidence
  UNION
  SELECT id FROM paired
), kept_tx AS MATERIALIZED (
  SELECT t.* FROM public.transactions t
   WHERE t.budget_id = $1 AND t.id IN (SELECT id FROM kept)
     AND NOT t.deleted AND NOT t.upcoming
)`;

/**
 * The budget's live, uncategorized rows without another side in open accounts that can
 * affect the transfer plan: rows with a structural partner, a payee transfer
 * rule, or strong bank evidence. Upcoming (future repeat) rows are left out.
 */
export async function listTransferCandidates(db: Queryable, budgetId: string): Promise<TransferCandidateSql[]> {
  const r = await db.query<TransferCandidateSql>(
    `${CANDIDATE_PREFILTER}${candidateSelect('kept_tx')}
     WHERE t.budget_id = $1 AND NOT t.deleted AND NOT t.upcoming AND NOT a.deleted AND NOT a.closed
       AND t.transfer_transaction_id IS NULL AND t.category_id IS NULL`,
    [budgetId],
  );
  return r.rows;
}

/** Specific rows of the budget in the candidate shape (any state; missing ids are absent). */
export async function getTransferRows(db: Queryable, budgetId: string, ids: readonly string[]): Promise<TransferCandidateSql[]> {
  if (ids.length === 0) return [];
  const r = await db.query<TransferCandidateSql>(
    `${candidateSelect('transactions')}
     WHERE t.budget_id = $1 AND t.id = ANY($2) AND NOT t.deleted AND NOT a.deleted`,
    [budgetId, ids],
  );
  return r.rows;
}

/** Specific rows that the unfiltered candidate query used to return (hydrates rule rows the prefilter drops). */
export async function getTransferCandidatesByIds(
  db: Queryable,
  budgetId: string,
  ids: readonly string[],
): Promise<TransferCandidateSql[]> {
  if (ids.length === 0) return [];
  const r = await db.query<TransferCandidateSql>(
    `${candidateSelect('transactions')}
     WHERE t.budget_id = $1 AND t.id = ANY($2) AND NOT t.deleted AND NOT t.upcoming AND NOT a.deleted AND NOT a.closed
       AND t.transfer_transaction_id IS NULL AND t.category_id IS NULL`,
    [budgetId, ids],
  );
  return r.rows;
}

/** The original JSON of each row, for old expressions only (see ROW_METADATA_SQL); ids not found are absent. */
export async function listRowMetadata(
  db: Queryable,
  budgetId: string,
  ids: readonly string[],
): Promise<Map<string, unknown>> {
  if (ids.length === 0) return new Map();
  const r = await db.query<{ id: string; metadata: unknown }>(
    `SELECT t.id, ${ROW_METADATA_SQL} AS metadata
       FROM transactions t
       LEFT JOIN connection_transactions cs ON cs.transaction_id = t.id
      WHERE t.budget_id = $1 AND t.id = ANY($2::text[])`,
    [budgetId, ids],
  );
  return new Map(r.rows.map((row) => [row.id, row.metadata]));
}

/**
 * The other leg of one transfer, as SQL. ONE rule for every place that looks for
 * it — a person's link, and the features that read the same pairs — so they
 * cannot disagree about what a pair is: a live row that is no transfer yet, or
 * one that waits for its other side in the asking row's account; the exact opposite amount, dated within the same window, never one marked "not a
 * transfer". Which account the row must sit in is the caller's own predicate.
 *
 * Aliases and placeholders are the caller's, so the same text serves a lookup by
 * parameter and a correlated subquery.
 */
export function freeCounterpart(refs: {
  /** Alias of the row that could be the other leg. */
  row: string;
  /** The account of the asking row. */
  account: string;
  amount: string;
  date: string;
  days: string;
}): string {
  return `not ${refs.row}.deleted
      and not ${refs.row}.upcoming
      and ${refs.row}.amount = ${refs.amount}
      and (${refs.row}.transfer_account_id is null or ${refs.row}.transfer_account_id = ${refs.account})
      and ${refs.row}.transfer_transaction_id is null
      and ${refs.row}.date >= (${refs.date})::date - (${refs.days})::int
      and ${refs.row}.date <= (${refs.date})::date + (${refs.days})::int
      and not exists (
        select 1 from public.transfer_marks tm
         where tm.transaction_id = ${refs.row}.id and tm.state = 'dismissed'
      )`;
}

/**
 * The row of `accountId` that could be the other leg of a row in `ownAccountId` for `amount` around `date` (live, without another
 * side): one that waits for that account first, then the closest. `waitingOnly`: no other than such a one.
 */
export async function findCounterpartInAccount(
  db: Queryable,
  budgetId: string,
  accountId: string,
  ownAccountId: string,
  amount: number,
  date: string,
  maxDays: number,
  waitingOnly = false,
): Promise<string | undefined> {
  const r = await db.query<{ id: string }>(
    `SELECT t.id FROM transactions t
     WHERE t.budget_id = $1 AND t.account_id = $2
       AND ${freeCounterpart({ row: 't', account: '$6', amount: '$3', date: '$4', days: '$5' })}
       AND (t.transfer_account_id IS NOT NULL OR NOT $7)
     ORDER BY (t.transfer_account_id IS NULL), abs(t.date - $4::date), (t.category_id IS NOT NULL), t.date, t.id
     LIMIT 1`,
    [budgetId, accountId, amount, date, maxDays, ownAccountId, waitingOnly],
  );
  return r.rows[0]?.id;
}

/** Ids of `ids` that are live rows of the budget. */
export async function liveTransactionIdsInBudget(db: Queryable, budgetId: string, ids: readonly string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const r = await db.query<{ id: string }>(
    'SELECT id FROM transactions WHERE budget_id = $1 AND id = ANY($2) AND NOT deleted',
    [budgetId, ids],
  );
  return new Set(r.rows.map((row) => row.id));
}

// ---- payee rules --------------------------------------------------------------

/** A payee's transfer answer (`transfer_rule = 'account'`, budget-oe8f) as the matcher reads it. */
export interface TransferRuleSql {
  payee_id: string;
  account_id: string | null;
}

/** The budget's live payees that have a transfer answer. */
export async function listTransferRules(db: Queryable, budgetId: string): Promise<TransferRuleSql[]> {
  const r = await db.query<TransferRuleSql>(
    `SELECT p.id AS payee_id, p.transfer_rule_account_id AS account_id
       FROM payees p WHERE p.budget_id = $1 AND NOT p.deleted AND p.transfer_rule = 'account'`,
    [budgetId],
  );
  return r.rows;
}

/** A row of a payee with what tells its counterparty. `text` is the bank's, read only where the bank fields name nobody. */
export interface PayeeHistoryRow extends PartyFields, Pick<BankFields, 'own_document'> {
  id: string;
  payee_id: string;
  text: string | null;
}

/**
 * The live rows of these payees, and every row the budget linked as a transfer or marked "not a transfer", each with the payee it
 * has or had before the link. A link keeps the payee's id from then: where that payee was merged since, it is the payee that was
 * kept, through every later merge (`KEPT_PAYEES_CTES`).
 * One query with only these columns: `listBankFields` builds the whole object, which is slow for a payee's whole history.
 */
export async function listTransferPayeeHistory(db: Queryable, budgetId: string, payeeIds: readonly string[]): Promise<PayeeHistoryRow[]> {
  if (payeeIds.length === 0) return [];
  const r = await db.query<PayeeHistoryRow>(
    `WITH RECURSIVE ${KEPT_PAYEES_CTES}
     SELECT t.id, COALESCE(k.target_id, l.prev_payee_id, t.payee_id) AS payee_id,
            op.document, op.branch, op.account_number, op.name, pt.own_document,
            CASE WHEN num_nonnulls(op.document, op.branch, op.account_number) = 0 THEN ${BANK_TEXT_SQL} END AS text
       FROM transactions t
       LEFT JOIN connection_transactions cs ON cs.transaction_id = t.id${BANK_FIELDS_JOINS}
       LEFT JOIN transfer_links l ON l.transaction_id = t.id
       LEFT JOIN kept k ON k.id = l.prev_payee_id
       LEFT JOIN transfer_marks m ON m.transaction_id = t.id
      WHERE t.budget_id = $1 AND NOT t.deleted AND COALESCE(l.prev_payee_id, t.payee_id) IS NOT NULL
        AND (t.payee_id = ANY($2::text[]) OR l.prev_payee_id IS NOT NULL OR m.state = 'dismissed')`,
    [budgetId, payeeIds],
  );
  return r.rows;
}

// ---- marks ----------------------------------------------------------------------

export async function setTransferMarks(
  db: Queryable,
  budgetId: string,
  ids: readonly string[],
  // A stored state: undo puts back exactly the mark an accept replaced, which may be an old `outside`.
  state: StoredTransferMark | null,
): Promise<number> {
  if (ids.length === 0) return 0;
  if (state === null) {
    const r = await db.query('DELETE FROM transfer_marks WHERE budget_id = $1 AND transaction_id = ANY($2)', [budgetId, ids]);
    return r.rowCount ?? 0;
  }
  const r = await db.query(
    `INSERT INTO transfer_marks (transaction_id, budget_id, state)
     SELECT id, budget_id, $3 FROM transactions WHERE budget_id = $1 AND id = ANY($2)
     ON CONFLICT (transaction_id) DO UPDATE SET state = EXCLUDED.state, released = NULL, created_at = now(),
       previous = CASE WHEN EXCLUDED.state <> 'dismissed' THEN NULL
                       WHEN transfer_marks.state = 'dismissed' THEN transfer_marks.previous
                       ELSE jsonb_build_object('state', transfer_marks.state, 'released', transfer_marks.released) END`,
    [budgetId, ids, state],
  );
  return r.rowCount ?? 0;
}

/** Take "not a transfer" back: the mark each of these rows had before it, or none. Other marks stay as they are. */
export async function restoreMarksBeforeDismissal(db: Queryable, budgetId: string, ids: readonly string[]): Promise<number> {
  const r = await db.query(
    `WITH restored AS (
       UPDATE transfer_marks SET state = previous->>'state', released = NULLIF(previous->'released', 'null'), previous = NULL
        WHERE budget_id = $1 AND transaction_id = ANY($2) AND state = 'dismissed' AND previous IS NOT NULL RETURNING 1
     ), removed AS (
       DELETE FROM transfer_marks WHERE budget_id = $1 AND transaction_id = ANY($2) AND state = 'dismissed' AND previous IS NULL RETURNING 1
     )
     SELECT 1 FROM restored UNION ALL SELECT 1 FROM removed`,
    [budgetId, ids],
  );
  return r.rowCount ?? 0;
}

// ---- links ----------------------------------------------------------------------

export interface TransferLinkSql {
  transaction_id: string;
  peer_transaction_id: string;
  method: 'auto' | 'rule' | 'user';
  prev_payee_id: string | null;
  prev_category_id: string | null;
  prev_blocked: boolean | null;
  /** The import hint the link removed; null also for links made before it was kept (0026). */
  prev_hint_account_id: string | null;
  /** The row waited for its other side: the account it was a transfer to. Null also for links made before it was kept (0034). */
  prev_transfer_account_id: string | null;
  created_mirror: boolean;
  /** When it was made, exactly: it tells whose link it is ({@link STEP_MADE_LINK}). Not given: now. */
  created_at?: string;
}

/** Point both legs at each other with their transfer payees; categories cleared (both accounts on budget). */
export async function writeTransferLeg(
  db: Queryable,
  legId: string,
  peerAccountId: string,
  /** Null for a row that waits for its other side. */
  peerId: string | null,
  payeeId: string,
  opts: { clearCategory?: boolean } = {},
): Promise<void> {
  await db.query(
    `UPDATE transactions SET transfer_account_id = $2, transfer_transaction_id = $3, payee_id = $4,
            category_id = CASE WHEN $5 THEN NULL ELSE category_id END WHERE id = $1`,
    [legId, peerAccountId, peerId, payeeId, opts.clearCategory ?? true],
  );
}

export async function insertTransferLink(db: Queryable, budgetId: string, link: TransferLinkSql): Promise<void> {
  await db.query(
    `INSERT INTO transfer_links
       (transaction_id, budget_id, peer_transaction_id, method, prev_payee_id, prev_category_id, prev_blocked, created_mirror, prev_hint_account_id, prev_transfer_account_id, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,COALESCE($11::timestamptz, now()))
     ON CONFLICT (transaction_id) DO UPDATE SET peer_transaction_id = EXCLUDED.peer_transaction_id,
       method = EXCLUDED.method, prev_payee_id = EXCLUDED.prev_payee_id, prev_category_id = EXCLUDED.prev_category_id,
       prev_blocked = EXCLUDED.prev_blocked, created_mirror = EXCLUDED.created_mirror,
       prev_hint_account_id = EXCLUDED.prev_hint_account_id, prev_transfer_account_id = EXCLUDED.prev_transfer_account_id,
       created_at = EXCLUDED.created_at`,
    [
      link.transaction_id,
      budgetId,
      link.peer_transaction_id,
      link.method,
      link.prev_payee_id,
      link.prev_category_id,
      link.prev_blocked,
      link.created_mirror,
      // A keep-duplicate snapshot written before 0026 or 0034 has none.
      link.prev_hint_account_id ?? null,
      link.prev_transfer_account_id ?? null,
      link.created_at ?? null,
    ],
  );
}

/** Link records of `ids` and of their peers. */
export async function getTransferLinks(db: Queryable, budgetId: string, ids: readonly string[]): Promise<TransferLinkSql[]> {
  if (ids.length === 0) return [];
  const r = await db.query<TransferLinkSql>(
    `SELECT transaction_id, peer_transaction_id, method, prev_payee_id, prev_category_id, prev_blocked, created_mirror, prev_hint_account_id, prev_transfer_account_id, created_at::text AS created_at
     FROM transfer_links
     WHERE budget_id = $1 AND (transaction_id = ANY($2) OR peer_transaction_id = ANY($2))`,
    [budgetId, ids],
  );
  return r.rows;
}

export async function deleteTransferLinks(db: Queryable, budgetId: string, ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return;
  await db.query('DELETE FROM transfer_links WHERE budget_id = $1 AND transaction_id = ANY($2)', [budgetId, ids]);
}

/** Restore a leg's pre-link payee and category and drop its other side; it stays a transfer only when it was one that waited. */
export async function restoreUnlinkedLeg(
  db: Queryable,
  legId: string,
  prev: { payeeId: string | null; categoryId: string | null; transferAccountId: string | null },
): Promise<void> {
  await db.query(
    `UPDATE transactions SET transfer_account_id = $4, transfer_transaction_id = NULL, payee_id = $2, category_id = $3 WHERE id = $1`,
    [legId, prev.payeeId, prev.categoryId, prev.transferAccountId],
  );
}

/** Who linked each still-linked leg of the budget (rows whose link record matches their pointers). */
export async function listTransferLinkMethods(db: Queryable, budgetId: string): Promise<Map<string, 'auto' | 'rule' | 'user'>> {
  const r = await db.query<{ transaction_id: string; method: 'auto' | 'rule' | 'user' }>(
    `SELECT l.transaction_id, l.method FROM transfer_links l
     JOIN transactions t ON t.id = l.transaction_id
     WHERE l.budget_id = $1 AND NOT t.deleted AND t.transfer_transaction_id = l.peer_transaction_id`,
    [budgetId],
  );
  return new Map(r.rows.map((row) => [row.transaction_id, row.method]));
}

/** The live transfer pointers of `ids` (to tell a still-linked pair from a stale record). */
export async function getTransferPointers(
  db: Queryable,
  budgetId: string,
  ids: readonly string[],
): Promise<Map<string, { account_id: string; amount: string; cleared: 'cleared' | 'uncleared' | 'reconciled'; transfer_transaction_id: string | null; deleted: boolean }>> {
  if (ids.length === 0) return new Map();
  const r = await db.query(
    `SELECT id, account_id, amount, cleared, transfer_transaction_id, deleted FROM transactions WHERE budget_id = $1 AND id = ANY($2)`,
    [budgetId, ids],
  );
  return new Map(r.rows.map((row) => [row.id as string, row]));
}

/** A live account of the budget with what linking needs; undefined when absent. */
export async function getTransferAccount(
  db: Queryable,
  budgetId: string,
  accountId: string,
): Promise<{ id: string; name: string; on_budget: boolean; closed: boolean } | undefined> {
  const r = await db.query<{ id: string; name: string; on_budget: boolean; closed: boolean }>(
    'SELECT id, name, on_budget, closed FROM accounts WHERE id = $1 AND budget_id = $2 AND NOT deleted',
    [accountId, budgetId],
  );
  return r.rows[0];
}

// ---- hints ----------------------------------------------------------------------

/** Remember which account an imported row's payee text pointed at (one per row). */
export async function setTransferHint(db: Queryable, budgetId: string, transactionId: string, accountId: string): Promise<void> {
  await db.query(
    `INSERT INTO transfer_hints (transaction_id, budget_id, account_id)
     SELECT id, budget_id, $3 FROM transactions WHERE id = $1 AND budget_id = $2
     ON CONFLICT (transaction_id) DO UPDATE SET account_id = EXCLUDED.account_id, created_at = now()`,
    [transactionId, budgetId, accountId],
  );
}

/** Give these rows back the hint their link record kept (call before the record is deleted); one set since stays. */
export async function restoreLinkHints(db: Queryable, budgetId: string, ids: readonly string[]): Promise<void> {
  await db.query(
    `INSERT INTO transfer_hints (transaction_id, budget_id, account_id)
     SELECT l.transaction_id, l.budget_id, a.id FROM transfer_links l JOIN accounts a ON a.id = l.prev_hint_account_id
      WHERE l.budget_id = $1 AND l.transaction_id = ANY($2)
     ON CONFLICT (transaction_id) DO NOTHING`,
    [budgetId, ids],
  );
}

/** Drop the hints of rows that were linked (the link is the answer). */
export async function clearTransferHints(db: Queryable, budgetId: string, ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return;
  await db.query('DELETE FROM transfer_hints WHERE budget_id = $1 AND transaction_id = ANY($2)', [budgetId, ids]);
}

// ---- categories on pairs ----------------------------------------------------------

/** Is a transfer of the row `t` with the account `other` inside the budget? Then it has no category. */
export const insideBudget = (t: string, other: string) => `(EXISTS (SELECT 1 FROM accounts own WHERE own.id = ${t}.account_id AND own.on_budget)
        AND EXISTS (SELECT 1 FROM accounts peer WHERE peer.budget_id = ${t}.budget_id AND peer.on_budget AND peer.id = ${other}))`;

/**
 * A leg of a transfer between two on-budget accounts carries no category
 * ("category not needed"), whatever wrote it. A leg is a row whose transfer
 * pointer names an on-budget peer account; a payee-only row with no pointers
 * (written by main or the other app) is not a pair here and is left as it is,
 * and a leg to an off-budget account keeps its category. Returns how many rows
 * were cleared.
 */
export async function clearCategoryOfOnBudgetTransfers(db: Queryable, budgetId: string, ids: readonly string[]): Promise<number> {
  if (ids.length === 0) return 0;
  const r = await db.query(
    `UPDATE transactions t SET category_id = NULL
      WHERE t.id = ANY($2) AND t.budget_id = $1 AND t.category_id IS NOT NULL
        AND ${insideBudget('t', 't.transfer_account_id')}`,
    [budgetId, ids],
  );
  return r.rowCount ?? 0;
}

// ---- releasing legs ----------------------------------------------------

/** The link record of one leg (the undo record of the matcher / a person's link), if any. */
export async function getTransferLink(db: Queryable, budgetId: string, transactionId: string): Promise<TransferLinkSql | undefined> {
  const r = await db.query<TransferLinkSql>(
    `SELECT transaction_id, peer_transaction_id, method, prev_payee_id, prev_category_id, prev_blocked, created_mirror, prev_hint_account_id, prev_transfer_account_id
     FROM transfer_links WHERE budget_id = $1 AND transaction_id = $2`,
    [budgetId, transactionId],
  );
  return r.rows[0];
}

/** What releasing a leg's mirror needs to know about the mirror row. */
export interface MirrorFacts {
  id: string;
  account_id: string;
  import_id: string | null;
  import_payee_name: string | null;
  upcoming: boolean;
}

/** A live row of the budget in the shape `releaseMirror` needs; undefined when absent or deleted. */
export async function getMirrorFacts(db: Queryable, budgetId: string, id: string): Promise<MirrorFacts | undefined> {
  const r = await db.query<MirrorFacts>(
    `SELECT id, account_id, import_id, import_payee_name, upcoming FROM transactions
     WHERE id = $1 AND budget_id = $2 AND NOT deleted`,
    [id, budgetId],
  );
  return r.rows[0];
}

/** The user-facing fields of a row (compared against the snapshot of a release). */
export interface RowFields {
  id: string;
  account_id: string;
  amount: string;
  date: string;
  memo: string | null;
  flag_color: string | null;
  flag_name: string | null;
  approved: boolean;
  cleared: 'cleared' | 'uncleared' | 'reconciled';
  payee_id: string | null;
  category_id: string | null;
  deleted: boolean;
}

export async function getRowFields(db: Queryable, budgetId: string, id: string): Promise<RowFields | undefined> {
  const r = await db.query<RowFields>(
    `SELECT id, account_id, amount::text AS amount, date::text AS date, memo, flag_color, flag_name, approved, cleared,
            payee_id, category_id, deleted
       FROM transactions WHERE id = $1 AND budget_id = $2`,
    [id, budgetId],
  );
  return r.rows[0];
}

/** What a released bank row looked like at the release (compared before it is re-linked). */
export interface ReleaseSnapshot {
  by: string;
  payee_id: string | null;
  category_id: string | null;
  date: string;
  amount: string;
  memo: string | null;
  flag_color: string | null;
  flag_name: string | null;
  approved: boolean;
  cleared: string;
}

/**
 * A leg released a bank row: mark it 'manual' (suggested, never auto-linked, as
 * after an unlink) and remember which leg released it and what the row looked
 * like. Any later write of the mark by someone else clears the record.
 */
export async function markReleased(db: Queryable, budgetId: string, row: RowFields, byLegId: string): Promise<void> {
  const snapshot: ReleaseSnapshot = {
    by: byLegId,
    payee_id: row.payee_id,
    category_id: row.category_id,
    date: row.date,
    amount: row.amount,
    memo: row.memo,
    flag_color: row.flag_color,
    flag_name: row.flag_name,
    approved: row.approved,
    cleared: row.cleared,
  };
  await db.query(
    `INSERT INTO transfer_marks (transaction_id, budget_id, state, released)
     VALUES ($1, $2, 'manual', $3)
     ON CONFLICT (transaction_id) DO UPDATE SET state = 'manual', released = EXCLUDED.released, previous = NULL, created_at = now()`,
    [row.id, budgetId, JSON.stringify(snapshot)],
  );
}

/**
 * The bank row THIS leg released (see `markReleased`) if it is still exactly as
 * the release left it: live, same account and opposite amount, unlinked, not
 * categorized or split, still marked 'manual' by that release (a later unlink,
 * "not a transfer" or link replaced the mark and with it the record) and with
 * no field changed since (payee, date, memo, flag, approval, cleared state).
 */
export async function findReleasedBankRow(
  db: Queryable,
  budgetId: string,
  legId: string,
  accountId: string,
  amount: number,
): Promise<string | undefined> {
  const r = await db.query<{ id: string; released: ReleaseSnapshot }>(
    `SELECT t.id, m.released FROM transfer_marks m JOIN transactions t ON t.id = m.transaction_id
      WHERE m.budget_id = $1 AND m.state = 'manual' AND m.released->>'by' = $2
        AND t.budget_id = $1 AND t.account_id = $3 AND NOT t.deleted AND NOT t.upcoming AND t.import_id IS NOT NULL
        AND t.amount = $4 AND t.transfer_account_id IS NULL AND t.transfer_transaction_id IS NULL AND t.category_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM subtransactions s WHERE s.transaction_id = t.id AND NOT s.deleted)`,
    [budgetId, legId, accountId, amount],
  );
  if (r.rows.length !== 1) return undefined;
  const found = r.rows[0]!;
  const now = await getRowFields(db, budgetId, found.id);
  const was = found.released;
  const same =
    now &&
    now.payee_id === (was.payee_id && (await keptPayeeId(db, budgetId, was.payee_id))) &&
    now.category_id === was.category_id &&
    now.date === was.date &&
    now.amount === was.amount &&
    now.memo === was.memo &&
    now.flag_color === was.flag_color &&
    now.flag_name === was.flag_name &&
    now.approved === was.approved &&
    now.cleared === was.cleared;
  return same ? found.id : undefined;
}

// ---- assignments (budget-dldp) ------------------------------------------------------

/** The mark (and, of a "not a transfer" one, the mark before it) and import hint of each of these rows, before a step changes them. */
export async function getMarksAndHints(
  db: Queryable,
  budgetId: string,
  ids: readonly string[],
): Promise<Map<string, { mark: StoredTransferMark | null; before: StoredTransferMark | null; hint: string | null }>> {
  if (ids.length === 0) return new Map();
  const r = await db.query<{ id: string; mark: StoredTransferMark | null; before: StoredTransferMark | null; hint: string | null }>(
    `SELECT t.id, m.state AS mark, m.previous->>'state' AS before, h.account_id AS hint
       FROM transactions t
       LEFT JOIN transfer_marks m ON m.transaction_id = t.id
       LEFT JOIN transfer_hints h ON h.transaction_id = t.id
      WHERE t.budget_id = $1 AND t.id = ANY($2::text[])`,
    [budgetId, ids],
  );
  return new Map(r.rows.map((row) => [row.id, { mark: row.mark, before: row.before, hint: row.hint }]));
}

/**
 * Record one step the person can take back. An assign step names the account
 * its rows went to; an answer step (budget-oe8f) names the payee and, when the
 * answer is a category, that category (`accountId` is then the transfer
 * answer's optional default account, or null).
 */
export async function insertAssignment(
  db: Queryable,
  budgetId: string,
  a: {
    accountId: string | null;
    payeeId?: string | null;
    categoryId?: string | null;
    ruleId: string | null;
    ruleCreated: boolean;
    /** An approval of pairs matched by identity: their kind. */
    identityKind?: IdentityStepKind;
  },
  rows: readonly {
    transactionId: string;
    prevMark: StoredTransferMark | null;
    prevHint: string | null;
    prevCategoryId?: string | null;
    /** The other row's hint, when the step linked a row that was there. */
    prevCounterpartHint?: string | null;
    /** A category answer: the row this one was linked to until the answer took the pair apart. */
    prevCounterpartId?: string | null;
  }[],
): Promise<string> {
  const r = await db.query<{ id: string }>(
    `INSERT INTO transfer_assignments (budget_id, account_id, payee_id, category_id, rule_id, rule_created, identity_kind)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
    [budgetId, a.accountId, a.payeeId ?? null, a.categoryId ?? null, a.ruleId, a.ruleCreated, a.identityKind ?? null],
  );
  const id = r.rows[0].id;
  await db.query(
    `INSERT INTO transfer_assignment_rows (assignment_id, transaction_id, budget_id, prev_mark, prev_hint_account_id, prev_category_id, counterpart_id, prev_counterpart_hint_account_id,
                                           prev_account_id, prev_amount, prev_counterpart_account_id, prev_counterpart_payee_id)
     SELECT $1, v.id, $2, v.mark, v.hint, v.category, COALESCE(v.counterpart, t.transfer_transaction_id), v.counterpart_hint,
            CASE WHEN o.id IS NOT NULL THEN t.account_id END, CASE WHEN o.id IS NOT NULL THEN t.amount END, o.account_id, o.payee_id
       FROM unnest($3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[]) AS v(id, mark, hint, category, counterpart_hint, counterpart)
       JOIN transactions t ON t.id = v.id AND t.budget_id = $2
       LEFT JOIN transactions o ON o.id = v.counterpart AND o.budget_id = $2`,
    [
      id,
      budgetId,
      rows.map((x) => x.transactionId),
      rows.map((x) => x.prevMark),
      rows.map((x) => x.prevHint),
      rows.map((x) => x.prevCategoryId ?? null),
      rows.map((x) => x.prevCounterpartHint ?? null),
      rows.map((x) => x.prevCounterpartId ?? null),
    ],
  );
  return id;
}

export type IdentityStepKind = 'full' | 'weak' | 'partial' | 'mixed';

export interface AssignmentSql {
  id: string;
  account_id: string | null;
  /** Answer steps only: the payee whose answer was applied. */
  payee_id: string | null;
  /** Answer steps with a category answer: the category the rows were filled with. */
  category_id: string | null;
  rule_id: string | null;
  rule_created: boolean;
  undone: boolean;
}

/** One assignment of the budget, locked (an undo); undefined when it is another budget's or absent. */
export async function lockAssignment(db: Queryable, budgetId: string, id: string): Promise<AssignmentSql | undefined> {
  const r = await db.query<AssignmentSql>(
    `SELECT id, account_id, payee_id, category_id, rule_id, rule_created, undone_at IS NOT NULL AS undone
       FROM transfer_assignments WHERE budget_id = $1 AND id = $2 FOR UPDATE`,
    [budgetId, id],
  );
  return r.rows[0];
}

/**
 * Is row `t` linked by the very link step `a` made? To the row it linked it to
 * (`x.counterpart_id`), and by a link record as old as the step, as both are
 * written in one transaction. The same two rows taken apart and linked again
 * by hand are the person's (budget-tgbh).
 */
export const STEP_MADE_LINK = `(t.transfer_transaction_id = x.counterpart_id AND EXISTS (
   SELECT 1 FROM transfer_links l
    WHERE l.transaction_id = t.id AND l.peer_transaction_id = x.counterpart_id AND l.created_at = a.created_at))`;

/**
 * Does a row still hold what the step did? A transfer step (assign or answer):
 * still linked by the link the step made ({@link STEP_MADE_LINK}), so a row
 * the person re-linked by hand is theirs. A category answer: still carrying that category for the same
 * payee (a row moved to another payee is theirs), or money in, which takes no
 * category, whose pair the answer took apart and which nobody answered since
 * (a category it has now, also the same one, is the person's).
 * Alias `a` the step, `x` the step's row, `t` the transaction.
 */
export const STILL_HOLDS_STEP = `(NOT t.deleted AND CASE
   WHEN a.category_id IS NOT NULL THEN
     CASE WHEN x.counterpart_id IS NOT NULL AND t.amount > 0 THEN t.category_id IS NULL AND t.transfer_transaction_id IS NULL
       ELSE t.category_id = a.category_id END
     AND (a.payee_id IS NULL OR t.payee_id = a.payee_id)
   ELSE ${STEP_MADE_LINK}
 END)`;

export interface AssignmentRowSql {
  transaction_id: string;
  prev_mark: StoredTransferMark | null;
  prev_hint_account_id: string | null;
  /** The category an earlier answer had given the row before this answer step filled it; else null. */
  prev_category_id: string | null;
  /** The row the step linked it to; of a category answer, the one it was linked to before. */
  counterpart_id: string | null;
  prev_counterpart_hint_account_id: string | null;
  /** Of a category answer. */
  category_step: boolean;
  /** Live and still holding what the step did ({@link STILL_HOLDS_STEP}). */
  still_linked: boolean;
}

export async function listAssignmentRows(db: Queryable, budgetId: string, assignmentId: string): Promise<AssignmentRowSql[]> {
  const r = await db.query<AssignmentRowSql>(
    `SELECT x.transaction_id, x.prev_mark, x.prev_hint_account_id, x.prev_category_id, x.counterpart_id, x.prev_counterpart_hint_account_id, a.category_id IS NOT NULL AS category_step,
            ${STILL_HOLDS_STEP} AS still_linked
       FROM transfer_assignment_rows x
       JOIN transfer_assignments a ON a.id = x.assignment_id
       JOIN transactions t ON t.id = x.transaction_id
      WHERE x.budget_id = $1 AND x.assignment_id = $2
      ORDER BY x.transaction_id`,
    [budgetId, assignmentId],
  );
  return r.rows;
}

/**
 * Open the steps again that this answer step took back when it was given: they were undone in the transaction that made it,
 * so at the very time it was created. The pairs just linked again (`linked`, one row of each) are the links those steps had made.
 */
export async function reopenReplacedSteps(db: Queryable, budgetId: string, id: string, linked: readonly string[]): Promise<void> {
  await db.query(
    `WITH reopened AS (
       UPDATE transfer_assignments o SET undone_at = NULL
         FROM transfer_assignments a
        WHERE a.budget_id = $1 AND a.id = $2 AND o.budget_id = $1 AND o.payee_id = a.payee_id AND o.undone_at = a.created_at
       RETURNING o.id, o.created_at, o.category_id
     ), made AS (
       SELECT x.transaction_id AS id, x.counterpart_id AS other, max(r.created_at) AS created_at
         FROM reopened r JOIN transfer_assignment_rows x ON x.assignment_id = r.id
        WHERE r.category_id IS NULL AND x.counterpart_id IS NOT NULL AND (x.transaction_id = ANY($3::text[]) OR x.counterpart_id = ANY($3::text[]))
        GROUP BY 1, 2
     )
     UPDATE transfer_links l SET created_at = made.created_at
       FROM made
      WHERE l.budget_id = $1
        AND ((l.transaction_id = made.id AND l.peer_transaction_id = made.other) OR (l.transaction_id = made.other AND l.peer_transaction_id = made.id))`,
    [budgetId, id, linked],
  );
}

/** Of the pairs a category step took apart, how many are not linked to each other now; a pair with both rows in the step counts once. */
export async function countPairsApart(db: Queryable, budgetId: string, assignmentId: string): Promise<number> {
  const r = await db.query<{ n: number }>(
    `SELECT count(DISTINCT (LEAST(x.transaction_id, x.counterpart_id), GREATEST(x.transaction_id, x.counterpart_id)))::int AS n
       FROM transfer_assignment_rows x
       JOIN transfer_assignments a ON a.id = x.assignment_id AND a.category_id IS NOT NULL
       JOIN transactions t ON t.id = x.transaction_id
      WHERE x.budget_id = $1 AND x.assignment_id = $2 AND t.transfer_transaction_id IS DISTINCT FROM x.counterpart_id AND x.counterpart_id IS NOT NULL`,
    [budgetId, assignmentId],
  );
  return r.rows[0]!.n;
}

/**
 * The pairs a category step took apart from these rows of it that can be linked as they were: both rows live, free, without a
 * category, not marked "not a transfer", and in the account, with the amount and (the other row) the payee the step recorded, or
 * the payee that one was merged into. One it recorded nothing of is not among them.
 */
export async function unchangedPairs(db: Queryable, budgetId: string, assignmentId: string, ids: readonly string[]): Promise<[string, string][]> {
  if (ids.length === 0) return [];
  const free = (t: string, a: string, other: string) => `NOT ${t}.deleted AND ${t}.transfer_transaction_id IS NULL AND (${t}.transfer_account_id IS NULL OR ${t}.transfer_account_id = ${other}.account_id) AND ${t}.category_id IS NULL
        AND NOT ${a}.deleted AND ${a}.on_budget
        AND NOT EXISTS (SELECT 1 FROM transfer_marks m WHERE m.transaction_id = ${t}.id AND m.state = 'dismissed')
        AND NOT EXISTS (SELECT 1 FROM subtransactions s WHERE s.transaction_id = ${t}.id AND NOT s.deleted)`;
  const r = await db.query<{ id: string; other: string }>(
    `WITH RECURSIVE ${KEPT_PAYEES_CTES}
     SELECT t.id, o.id AS other
       FROM transfer_assignment_rows x
       JOIN transactions t ON t.id = x.transaction_id AND t.budget_id = $1 JOIN accounts a ON a.id = t.account_id
       JOIN transactions o ON o.id = x.counterpart_id AND o.budget_id = $1 JOIN accounts oa ON oa.id = o.account_id
       LEFT JOIN kept k ON k.id = x.prev_counterpart_payee_id
      WHERE x.assignment_id = $2 AND x.transaction_id = ANY($3::text[])
        AND t.account_id = x.prev_account_id AND o.account_id = x.prev_counterpart_account_id
        AND t.amount = x.prev_amount AND o.amount = -t.amount
        AND o.payee_id IS NOT DISTINCT FROM COALESCE(k.target_id, x.prev_counterpart_payee_id) AND ${free('t', 'a', 'o')} AND ${free('o', 'oa', 't')}
      ORDER BY t.id`,
    [budgetId, assignmentId, ids],
  );
  return r.rows.map((x) => [x.id, x.other]);
}

export async function markAssignmentUndone(db: Queryable, budgetId: string, id: string): Promise<void> {
  await db.query('UPDATE transfer_assignments SET undone_at = now() WHERE budget_id = $1 AND id = $2', [budgetId, id]);
}

export interface AssignmentListSql {
  id: string;
  created_at: string;
  /** `assign` = rows assigned to an account, `answer` = a payee's standing answer applied, `identity` = pairs matched by identity approved. */
  kind: 'assign' | 'answer' | 'identity';
  identity_kind: IdentityStepKind | null;
  account_id: string | null;
  account_name: string | null;
  payee_id: string | null;
  payee_name: string | null;
  category_id: string | null;
  category_name: string | null;
  source_account_id: string | null;
  source_account_name: string | null;
  text: string | null;
  rows: number;
  still_linked: number;
  amount: string;
  rule_kept: boolean;
}

/** The budget's steps not undone, newest first (at most `limit`); `accountId` keeps those touching it on either side. */
export async function listAssignments(db: Queryable, budgetId: string, accountId: string | null, limit: number): Promise<AssignmentListSql[]> {
  const r = await db.query<AssignmentListSql>(
    `SELECT a.id, to_char(a.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created_at,
            CASE WHEN a.identity_kind IS NOT NULL THEN 'identity' WHEN a.payee_id IS NULL THEN 'assign' ELSE 'answer' END AS kind, a.identity_kind,
            a.account_id, acc.name AS account_name,
            a.payee_id, pay.name AS payee_name, a.category_id, cat.name AS category_name,
            src.account_id AS source_account_id, sacc.name AS source_account_name,
            COALESCE(rr.condition, src.text) AS text, stats.rows, stats.still_linked, stats.amount::text AS amount,
            (a.rule_created AND rr.id IS NOT NULL) AS rule_kept
       FROM transfer_assignments a
       LEFT JOIN accounts acc ON acc.id = a.account_id
       LEFT JOIN payees pay ON pay.id = a.payee_id AND pay.budget_id = a.budget_id
       LEFT JOIN categories cat ON cat.id = a.category_id AND cat.budget_id = a.budget_id
       LEFT JOIN payee_renaming_rules rr ON rr.id = a.rule_id AND rr.budget_id = a.budget_id
       LEFT JOIN LATERAL (
         SELECT t.account_id, NULLIF(btrim(COALESCE(t.import_payee_name_original, t.import_payee_name, p.name, '')), '') AS text
           FROM transfer_assignment_rows x JOIN transactions t ON t.id = x.transaction_id LEFT JOIN payees p ON p.id = t.payee_id
          WHERE x.assignment_id = a.id ORDER BY t.date DESC, t.id LIMIT 1) src ON true
       LEFT JOIN accounts sacc ON sacc.id = src.account_id
       CROSS JOIN LATERAL (
         SELECT count(*)::int AS rows,
                (count(*) FILTER (WHERE ${STILL_HOLDS_STEP}))::int AS still_linked,
                COALESCE(sum(t.amount) FILTER (WHERE ${STILL_HOLDS_STEP}), 0) AS amount
           FROM transfer_assignment_rows x JOIN transactions t ON t.id = x.transaction_id
          WHERE x.assignment_id = a.id) stats
      WHERE a.budget_id = $1 AND a.undone_at IS NULL
        AND ($2::text IS NULL OR a.account_id = $2 OR src.account_id = $2)
      ORDER BY a.created_at DESC, a.id
      LIMIT $3`,
    [budgetId, accountId, limit],
  );
  return r.rows;
}

/**
 * The steps that applied THIS payee's standing answer and were not taken back
 * (newest first), and whether each filled a category or linked transfers:
 * changing an answer undoes those the new one contradicts (budget-oe8f).
 * `onlyUnpaired`: all it still holds is money in whose pair it took apart.
 */
export async function listPayeeAnswerSteps(
  db: Queryable,
  budgetId: string,
  payeeId: string,
): Promise<({ id: string; kind: 'transfer' } | { id: string; kind: 'category'; categoryId: string; onlyUnpaired: boolean })[]> {
  const r = await db.query<{ id: string; category_id: string | null; only_unpaired: boolean | null }>(
    `SELECT a.id, a.category_id, held.only_unpaired
       FROM transfer_assignments a
       CROSS JOIN LATERAL (
         SELECT bool_and(t.category_id IS NULL) AS only_unpaired
           FROM transfer_assignment_rows x JOIN transactions t ON t.id = x.transaction_id
          WHERE a.category_id IS NOT NULL AND x.assignment_id = a.id AND ${STILL_HOLDS_STEP}) held
      WHERE a.budget_id = $1 AND a.payee_id = $2 AND a.undone_at IS NULL
      ORDER BY a.created_at DESC, a.id`,
    [budgetId, payeeId],
  );
  return r.rows.map(({ id, category_id: categoryId, only_unpaired }) =>
    categoryId === null ? { id, kind: 'transfer' } : { id, kind: 'category', categoryId, onlyUnpaired: only_unpaired === true },
  );
}

