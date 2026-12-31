/**
 * Budget store: transactions and split legs. SQL only (moved verbatim from
 * routes/transactions.ts); every function takes a Queryable.
 */
import { counterpartyKey, counterpartyOf, ownDocuments } from '@shared/domain/counterparty';
import { createHash } from 'node:crypto';
import { listOwnDocuments } from './account-identity';
import { BANK_FIELDS_JOINS, BANK_FIELDS_SQL } from './bank-fields';
import type { Queryable } from '../../core/db';
import type { LedgerRow } from '../domain/transactions';

/** Every column of `transactions` but the stored statement JSON (`metadata`), which no answer carries. */
export const TRANSACTION_COLUMNS = [
  'id', 'budget_id', 'account_id', 'date', 'amount', 'payee_id', 'category_id', 'memo', 'cleared', 'approved', 'flag_color', 'flag_name',
  'transfer_account_id', 'transfer_transaction_id', 'reconciliation_transfer', 'matched_transaction_id', 'import_id', 'import_payee_name',
  'import_payee_name_original', 'debt_transaction_type', 'deleted', 'repeat', 'repeat_rule_id', 'occurrence_date', 'upcoming', 'created_at',
] as const;
const columnsOf = (alias: string): string => TRANSACTION_COLUMNS.map((column) => `${alias}.${column}`).join(', ');

/** Live register rows of a budget, newest first, with the payee name. */
export async function listLiveTransactions(db: Queryable, budgetId: string) {
  const result = await db.query(
    // payee_name rides along because GET /payees deliberately omits transfer
    // payees ("Transfer : <account>"), so the client cannot resolve payee_id
    // for transfer legs from that list (backup export lost them).
    `SELECT ${columnsOf('t')}, p.name AS payee_name, ${BANK_FIELDS_SQL} AS bank_fields
     FROM transactions t
     LEFT JOIN payees p ON p.id = t.payee_id AND p.budget_id=t.budget_id
     LEFT JOIN connection_transactions cs ON cs.transaction_id=t.id AND cs.budget_id=t.budget_id${BANK_FIELDS_JOINS}
     WHERE t.budget_id = $1 AND t.deleted = false
     ORDER BY t.date DESC, t.created_at DESC, t.id`,
    [budgetId],
  );
  const own = ownDocuments(result.rows.map((r) => r.bank_fields), await listOwnDocuments(db, budgetId));
  for (const row of result.rows) {
    const cp = counterpartyOf(row.bank_fields);
    delete row.bank_fields;
    const key = cp && counterpartyKey(cp, { ownDocuments: own });
    if (key && !key.startsWith('name:')) {
      const hash = (value: string) =>
        createHash('sha256')
          .update(budgetId + '|' + value)
          .digest('hex');
      row.counterparty_key = hash(key);
      const document = cp && counterpartyKey({ ...cp, agency: null, account: null }, { ownDocuments: own });
      // Normalized matching keys drop leading zeros. Display only the raw identifier's last four digits.
      const digits = cp?.document?.replace(/\D/g, '') ?? '';
      if (document?.startsWith('doc:') && digits.length > 4) {
        row.counterparty_document_key = hash(document);
        row.counterparty_document_suffix = digits.slice(-4);
      }
      if (key.startsWith('acct:') && cp?.account && !cp.account.includes('*') && !cp.agency?.includes('*')) {
        row.counterparty_account_key = hash(key);
        const account = cp.account.replace(/\D/g, '');
        if (account.length > 4) row.counterparty_account_suffix = account.slice(-4);
      }
      row.counterparty_name = cp?.name ?? null;
    }
  }
  return result.rows;
}

/** Live split legs of a budget (grouped by transaction_id by the caller). */
export async function listLiveSubtransactions(db: Queryable, budgetId: string) {
  const subs = await db.query(
    `SELECT id, transaction_id, amount, memo, payee_id, category_id,
            transfer_account_id, transfer_transaction_id, deleted
     FROM subtransactions
     WHERE budget_id = $1 AND deleted = false
     ORDER BY created_at, id`,
    [budgetId],
  );
  return subs.rows;
}

export interface NewTransaction {
  budgetId: string;
  accountId: string;
  date: string;
  /** Signed milliunits. */
  amount: number;
  payeeId: string | null;
  categoryId: string | null;
  memo: string | null;
  cleared: string;
  approved: boolean;
  flag: string | null;
  repeat: string;
}

/** Insert one manual register row (flag_name NULL, not deleted). Returns the stored row. */
export async function insertTransaction(db: Queryable, t: NewTransaction) {
  const result = await db.query(
    `INSERT INTO transactions
      (budget_id, account_id, date, amount, payee_id, category_id, memo, cleared, approved, flag_color, flag_name, repeat, deleted)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NULL, $11, false)
     RETURNING ${TRANSACTION_COLUMNS.join(', ')}`,
    [
      t.budgetId,
      t.accountId,
      t.date,
      t.amount,
      t.payeeId,
      t.categoryId,
      t.memo,
      t.cleared,
      t.approved,
      t.flag,
      t.repeat,
    ],
  );
  return result.rows[0];
}

export async function getTransaction(db: Queryable, id: string) {
  return (await db.query(`SELECT ${columnsOf('t')} FROM transactions t WHERE t.id = $1`, [id])).rows[0];
}

/** import_ids of live rows on the account matching any LIKE pattern. */
export async function findImportIdsLike(db: Queryable, accountId: string, patterns: string[]): Promise<string[]> {
  const found = await db.query<{ import_id: string }>(
    // Prefix chars are digits/-/: so the only LIKE wildcard is the % suffix.
    'SELECT import_id FROM transactions WHERE account_id = $1 AND NOT deleted AND import_id LIKE ANY($2::text[])',
    [accountId, patterns],
  );
  return found.rows.map((r) => r.import_id);
}

/**
 * Live rows on the account whose import id matches any LIKE pattern, with the two texts a /bulk row is stored with: the
 * payee field it was imported under (`import_payee_name`: the file's text for a plain row, the payee name the client
 * chose for an associated one) and the statement text as the file wrote it (`import_payee_name_original`). Either is
 * null on rows stored before that column was filled.
 */
export interface ImportRowTexts {
  import_id: string;
  name: string | null;
  original: string | null;
}

export async function findImportRowTexts(
  db: Queryable,
  accountId: string,
  patterns: string[],
): Promise<ImportRowTexts[]> {
  const found = await db.query<ImportRowTexts>(
    `SELECT import_id, import_payee_name AS name, import_payee_name_original AS original
       FROM transactions WHERE account_id = $1 AND NOT deleted AND import_id LIKE ANY($2::text[])`,
    [accountId, patterns],
  );
  return found.rows;
}

export interface BulkImportRow {
  budgetId: string;
  accountId: string;
  date: string;
  amount: number;
  payeeId: string | null;
  categoryId: string | null;
  memo: string | null;
  importId: string;
  importPayeeName: string;
  importPayeeNameOriginal: string;
}

/**
 * Statement-import (/bulk) row: uncleared, unapproved, deduped on the live
 * (account_id, import_id) index. Returns the new id, or null when the import_id
 * already exists (DO NOTHING).
 */
export async function insertBulkImportRow(db: Queryable, r: BulkImportRow): Promise<string | null> {
  const inserted = await db.query<{ id: string }>(
    `INSERT INTO transactions
          (budget_id, account_id, date, amount, payee_id, category_id, memo, cleared, approved,
           flag_color, flag_name, repeat, deleted, import_id, import_payee_name, import_payee_name_original)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'uncleared', false, NULL, NULL, 'never', false, $8, $9, $10)
         ON CONFLICT (account_id, import_id) WHERE import_id IS NOT NULL AND NOT deleted
         DO NOTHING
         RETURNING id`,
    [
      r.budgetId,
      r.accountId,
      r.date,
      r.amount,
      r.payeeId,
      r.categoryId,
      r.memo,
      r.importId,
      r.importPayeeName,
      r.importPayeeNameOriginal,
    ],
  );
  return inserted.rows[0]?.id ?? null;
}

/** Set the payee of a row just inserted (the statement import creates a new payee only after its row is in). */
export async function setRowPayee(db: Queryable, id: string, payeeId: string | null): Promise<void> {
  await db.query('UPDATE transactions SET payee_id = $2 WHERE id = $1', [id, payeeId]);
}

/** The fields an edit needs from the live row it edits (scoped to the budget). */
export interface EditableTransaction {
  repeat_rule_id: string | null;
  occurrence_date: string | null;
  upcoming: boolean;
  account_id: string;
  amount: string;
  cleared: LedgerRow['cleared'];
  payee_id: string | null;
  category_id: string | null;
  transfer_transaction_id: string | null;
  transfer_account_id: string | null;
}

/**
 * Locks the row: what an edit reads here is what it takes back out of the balances, so nobody may change it before the edit is
 * written (the change would be counted twice).
 */
export async function getLiveTransactionInBudget(
  db: Queryable,
  id: string,
  budgetId: string,
): Promise<EditableTransaction | undefined> {
  const owned = await db.query<EditableTransaction>(
    'SELECT repeat_rule_id, occurrence_date, upcoming, account_id, amount, cleared, payee_id, category_id, transfer_transaction_id, transfer_account_id FROM transactions WHERE id = $1 AND budget_id = $2 AND deleted = false FOR NO KEY UPDATE',
    [id, budgetId],
  );
  return owned.rows[0];
}

/**
 * One SET entry of a transaction UPDATE: a bound column (`col = $n`) or a
 * literal assignment. Entries render in order, so the statement text is the
 * one the route used to build by hand.
 */
export type TxnSetEntry = { col: string; value: unknown } | { raw: string };

/** `UPDATE transactions SET <entries> WHERE id = $n`; no-op for an empty list. */
export async function updateTransactionSet(db: Queryable, id: string, entries: readonly TxnSetEntry[]): Promise<void> {
  if (entries.length === 0) return;
  const setCols: string[] = [];
  const values: unknown[] = [];
  let idx = 1;
  for (const e of entries) {
    if ('raw' in e) {
      setCols.push(e.raw);
    } else {
      setCols.push(`${e.col} = $${idx++}`);
      values.push(e.value);
    }
  }
  values.push(id);
  await db.query(`UPDATE transactions SET ${setCols.join(', ')} WHERE id = $${idx}`, values);
}

export async function softDeleteSubtransactionsOf(db: Queryable, transactionId: string): Promise<void> {
  await db.query('UPDATE subtransactions SET deleted = true WHERE transaction_id = $1', [transactionId]);
}

/** account/amount/cleared/upcoming of a row as stored (balance-delta input). */
export async function getLedgerRow(db: Queryable, id: string): Promise<LedgerRow | undefined> {
  const after = await db.query<LedgerRow>('SELECT account_id, amount, cleared, upcoming FROM transactions WHERE id = $1', [id]);
  return after.rows[0];
}

export type DeletedTransaction = {
  repeat_rule_id: string | null;
  occurrence_date: string | null;
  upcoming: boolean;
  transfer_transaction_id: string | null;
} & LedgerRow;

/** Soft-delete a live row of the budget; undefined when there was none. */
export async function softDeleteTransactionInBudget(
  db: Queryable,
  id: string,
  budgetId: string,
): Promise<DeletedTransaction | undefined> {
  const result = await db.query<DeletedTransaction>(
    'UPDATE transactions SET deleted = true WHERE id = $1 AND budget_id = $2 AND deleted = false RETURNING repeat_rule_id, occurrence_date, upcoming, account_id, amount, cleared, transfer_transaction_id',
    [id, budgetId],
  );
  return result.rows[0];
}

export interface ImportedTransaction {
  budgetId: string;
  accountId: string;
  /** ISO date (YYYY-MM-DD). */
  date: string;
  /** Signed milliunits. */
  amount: number;
  payeeId: string | null;
  importId: string;
  /** Rule-rewritten payee name, or null; stored as import_payee_name and _original. */
  importPayeeName: string | null;
  cleared: 'cleared' | 'uncleared';
}

/**
 * Bank-sync import row (connections sync): unapproved, uncategorized, no
 * memo, cleared as the bank reports it. No ON CONFLICT: the caller looked
 * the import_id up first. Returns the new id.
 */
export async function insertImportedTransaction(db: Queryable, t: ImportedTransaction): Promise<string> {
  const inserted = await db.query<{ id: string }>(
    `INSERT INTO transactions
               (budget_id, account_id, date, amount, payee_id, category_id, memo,
                cleared, approved, flag_color, flag_name, repeat, deleted,
                import_id, import_payee_name, import_payee_name_original)
             VALUES ($1, $2, $3, $4, $5, NULL, NULL,
                     $8, false, NULL, NULL, 'never', false, $6, $7, $7)
             RETURNING id`,
    [t.budgetId, t.accountId, t.date, t.amount, t.payeeId, t.importId, t.importPayeeName, t.cleared],
  );
  return inserted.rows[0]!.id;
}

/** Refresh the sync-owned fields of an imported row (cleared/approved untouched; memo cleared). */
export async function refreshImportedTransaction(
  db: Queryable,
  id: string,
  f: { date: string; amount: number; payeeId: string | null; importPayeeName: string | null },
): Promise<void> {
  await db.query(
    `UPDATE transactions
           SET date = $2, amount = $3, memo = NULL, payee_id = $4,
               import_payee_name = $5, import_payee_name_original = $5
           WHERE id = $1`,
    [id, f.date, f.amount, f.payeeId, f.importPayeeName],
  );
}

/** Give imported rows the ids their bank uses for them now; nothing else of them changes. */
export async function setImportIds(db: Queryable, rows: readonly { id: string; importId: string }[]): Promise<void> {
  await db.query(
    'UPDATE public.transactions t SET import_id = n.import_id FROM unnest($1::text[], $2::text[]) AS n(id, import_id) WHERE t.id = n.id',
    [rows.map((row) => row.id), rows.map((row) => row.importId)],
  );
}

/**
 * Tombstone one row of the account the bank no longer sends. Returns the row as it was at that moment (the caller applies the
 * delta), or undefined when a person deleted, moved or reconciled it since it was read: then it stays as it is.
 */
export async function tombstoneTransaction(db: Queryable, id: string, accountId: string): Promise<LedgerRow | undefined> {
  const { rows } = await db.query<LedgerRow>(
    `UPDATE public.transactions SET deleted = true
      WHERE id = $1 AND account_id = $2 AND NOT deleted AND cleared <> 'reconciled'
      RETURNING account_id, amount, cleared, upcoming`,
    [id, accountId],
  );
  return rows[0];
}

/**
 * Take back `tombstoneTransaction`: the bank sends the row again. It is as it was, in the account it was in, without a category
 * that was deleted since, on the row or on a part of a split one. Undefined when that account is deleted, or is closed and not `accountId` (the one being synced): a
 * closed account keeps the balance it was closed with.
 */
export async function restoreTransaction(db: Queryable, id: string, accountId: string): Promise<LedgerRow | undefined> {
  const { rows } = await db.query<LedgerRow>(
    `UPDATE public.transactions t
        SET deleted = false, category_id = (SELECT c.id FROM public.categories c WHERE c.id = t.category_id AND NOT c.deleted)
       FROM public.accounts a
      WHERE t.id = $1 AND t.deleted AND a.id = t.account_id AND NOT a.deleted AND (a.id = $2 OR NOT a.closed)
      RETURNING t.account_id, t.amount, t.cleared, t.upcoming`,
    [id, accountId],
  );
  if (rows[0]) {
    await db.query(
      'UPDATE public.subtransactions s SET category_id = NULL FROM public.categories c WHERE s.transaction_id = $1 AND c.id = s.category_id AND c.deleted',
      [id],
    );
  }
  return rows[0];
}

/**
 * The bank booked these rows on `date`, as far as their amounts and days tell. The uncleared ones are cleared. A day the person did
 * not change becomes the new one, but not of a row a sync leaves alone, such as a linked one. The person is to look at all of them
 * again but the reconciled ones, which are settled. Returns the rows that were uncleared (the caller moves the balance).
 */
export async function markBooked(db: Queryable, booked: readonly { id: string; date: string }[]): Promise<{ account_id: string; amount: number }[]> {
  const values = [booked.map((row) => row.id), booked.map((row) => row.date)];
  const { rows } = await db.query<{ account_id: string; amount: number; was: LedgerRow['cleared'] }>(
    `UPDATE public.transactions t
        SET cleared = CASE WHEN old.cleared = 'uncleared' THEN 'cleared' ELSE old.cleared END, approved = t.approved AND old.cleared = 'reconciled',
            date = CASE WHEN t.date = s.synced_date AND NOT s.blocked AND old.cleared <> 'reconciled' THEN n.date ELSE t.date END
       FROM (SELECT id, cleared FROM public.transactions WHERE id = ANY($1::text[]) ORDER BY id FOR NO KEY UPDATE) old
       JOIN unnest($1::text[], $2::date[]) AS n(id, date) ON n.id = old.id
       JOIN public.connection_transactions s ON s.transaction_id = old.id
      WHERE t.id = old.id
     RETURNING t.account_id, t.amount, old.cleared AS was`,
    values,
  );
  await db.query('UPDATE public.connection_transactions s SET synced_date = n.date FROM unnest($1::text[], $2::date[]) AS n(id, date) WHERE s.transaction_id = n.id', values);
  return rows.flatMap(({ was, ...row }) => (was === 'uncleared' ? [row] : []));
}

/** Does the transaction exist in this budget (any state)? */
export async function transactionInBudget(db: Queryable, id: string, budgetId: string): Promise<boolean> {
  const r = await db.query('SELECT 1 FROM transactions WHERE id = $1 AND budget_id = $2', [id, budgetId]);
  return r.rowCount !== 0;
}

/** A transaction with the names of its payee, category and account, and the account's bank link. */
export interface TransactionDetailRow extends Record<string, unknown> {
  id: string;
  date: string;
  payee_name: string | null;
  category_name: string | null;
  account_name: string;
  /** The account's bank connection (budget's own column); null when not linked. */
  account_connection_id: string | null;
  /** Institution name stored on the account. */
  account_institution: string | null;
}

/**
 * One transaction of `budgetId` (live or soft-deleted) for the detail read,
 * re-scoped by budget: another budget's id is indistinguishable from a bogus one.
 */
export async function getTransactionDetailInBudget(
  db: Queryable,
  id: string,
  budgetId: string,
): Promise<TransactionDetailRow | undefined> {
  const r = await db.query<TransactionDetailRow>(
    // The second `date` (plain YYYY-MM-DD) overrides t.date in the row object.
    `SELECT ${columnsOf('t')}, to_char(t.date, 'YYYY-MM-DD') AS date,
            p.name AS payee_name, c.name AS category_name, a.name AS account_name,
            a.connection_id AS account_connection_id, a.institution AS account_institution
     FROM transactions t
     JOIN accounts a ON a.id = t.account_id AND a.budget_id = t.budget_id
     LEFT JOIN payees p ON p.id = t.payee_id
     LEFT JOIN categories c ON c.id = t.category_id
     WHERE t.id = $1 AND t.budget_id = $2`,
    [id, budgetId],
  );
  return r.rows[0];
}

/** Live split legs of one transaction of `budgetId`, with category names. */
export async function listTransactionSubtransactions(db: Queryable, transactionId: string, budgetId: string) {
  const r = await db.query(
    `SELECT s.id, s.transaction_id, s.amount, s.memo, s.payee_id, s.category_id,
            s.transfer_account_id, s.transfer_transaction_id, s.deleted, c.name AS category_name
     FROM subtransactions s
     LEFT JOIN categories c ON c.id = s.category_id
     WHERE s.transaction_id = $1 AND s.budget_id = $2 AND s.deleted = false
     ORDER BY s.created_at, s.id`,
    [transactionId, budgetId],
  );
  return r.rows;
}

/** Write the payee category answer onto fresh rows that are still uncategorized. */
export async function applyPayeeCategories(
  db: Queryable,
  budgetId: string,
  rows: readonly { transaction_id: string; category_id: string }[],
): Promise<void> {
  if (rows.length === 0) return;
  await db.query(
    `update public.transactions t
        set category_id = v.category_id
       from unnest($2::text[], $3::text[]) as v(id, category_id)
      where t.id = v.id and t.budget_id = $1 and t.category_id is null`,
    [budgetId, rows.map((r) => r.transaction_id), rows.map((r) => r.category_id)],
  );
}

/**
 * Lock live rows of a payee-answer step in id order, the deadlock-free order,
 * returning the category and payee each one still has after the lock.
 */
export async function lockLiveTransactionsForAnswer(
  db: Queryable,
  budgetId: string,
  transactionIds: readonly string[],
): Promise<Map<string, { category_id: string | null; payee_id: string | null }>> {
  if (transactionIds.length === 0) return new Map();
  const ids = [...new Set(transactionIds)].sort();
  const r = await db.query<{ id: string; category_id: string | null; payee_id: string | null }>(
    `select id, category_id, payee_id
       from public.transactions
      where budget_id = $1 and id = any($2::text[]) and deleted = false
      order by id
      for update`,
    [budgetId, ids],
  );
  return new Map(r.rows.map((row) => [row.id, { category_id: row.category_id, payee_id: row.payee_id }]));
}
