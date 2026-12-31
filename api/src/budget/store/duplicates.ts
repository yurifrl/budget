/**
 * Budget store: potential duplicates (budget-slqx). SQL only; every function
 * takes a Queryable and every statement is scoped by budget_id.
 */
import type { Queryable } from '../../core/db';
import { insideBudget, TRANSFER_PAIR_DAYS, type TransferLinkSql } from './transfers';

export interface DuplicatePairSql {
  source: 'created' | 'by_hand';
  account_id: string;
  account_name: string;
  reconciliation_id: string;
  reconciliation_date: string;
  reconciliation_amount: string;
  reconciliation_payee_id: string | null;
  reconciliation_payee_name: string | null;
  bank_id: string;
  bank_date: string;
  bank_amount: string;
  bank_payee_id: string | null;
  bank_payee_name: string | null;
  other_account_id: string | null;
  other_account_name: string | null;
  other_side_waits: boolean;
  loses_category_id: string | null;
}

/** Did the row come from a bank or a file? */
const fromBank = (row: string) =>
  `(${row}.import_id IS NOT NULL OR EXISTS (SELECT 1 FROM connection_transactions ct WHERE ct.transaction_id = ${row}.id))`;
const isSplit = (row: string) => `EXISTS (SELECT 1 FROM subtransactions s WHERE s.transaction_id = ${row}.id AND NOT s.deleted)`;

/**
 * ONE rule for what a potential duplicate is, for the list and for the decisions, which check it again under lock: `r` is one side
 * of a transfer that is not from the bank and `k` a bank row of the same account and amount without another side.
 *  - `r` was created by the app (`reconciliation_transfer`), or entered by hand; never one the person reconciled. A hand row is a
 *    complete transfer without a split.
 *  - `k` is no transfer yet, or waits for the other account of `r` (budget-hl7l). Next to a hand row it is also one nobody decided
 *    about (UNDECIDED): no category of its own, no split, no "not a transfer" mark.
 * The rule has a part about `r`, a part about `k` and a part about the two together. $1 is the budget.
 */
const IS_NOT_FROM_BANK = `r.budget_id = $1 AND NOT r.deleted AND NOT r.upcoming
        AND r.transfer_account_id IS NOT NULL AND r.cleared <> 'reconciled'
        AND (r.transfer_transaction_id IS NULL OR EXISTS (
          SELECT 1 FROM transactions o
           WHERE o.id = r.transfer_transaction_id AND o.budget_id = r.budget_id AND o.account_id = r.transfer_account_id
             AND o.transfer_transaction_id = r.id AND NOT o.deleted AND NOT o.upcoming))
        AND (r.reconciliation_transfer OR (
          r.transfer_transaction_id IS NOT NULL AND NOT ${fromBank('r')} AND NOT ${isSplit('r')}))
        AND EXISTS (SELECT 1 FROM accounts live WHERE live.id = r.account_id AND live.budget_id = r.budget_id AND NOT live.deleted)`;

const IS_BANK_ROW_ALONE = `k.budget_id = $1 AND NOT k.deleted AND NOT k.upcoming AND NOT k.reconciliation_transfer
        AND k.transfer_transaction_id IS NULL AND ${fromBank('k')}`;

const UNDECIDED = `((k.category_id IS NULL OR k.transfer_account_id IS NOT NULL) AND NOT ${isSplit('k')}
          AND NOT EXISTS (SELECT 1 FROM transfer_marks m WHERE m.transaction_id = k.id AND m.state = 'dismissed'))`;

/** Same account and amount are compared next to this. `days` is the parameter with the days the two may be apart. */
const belongTogether = (undecided: string, days: string) => `k.id <> r.id
        AND (k.transfer_account_id IS NULL OR k.transfer_account_id = r.transfer_account_id)
        AND k.date BETWEEN r.date - ${days}::int AND r.date + ${days}::int
        AND (r.reconciliation_transfer OR ${undecided})`;

/**
 * The potential duplicates of the budget, closest date first; those with a live dismissal are hidden.
 *
 * The FULL JOIN is on purpose: Postgres can only run it with a hash or a sorted merge. As an inner join, with the statistics from
 * before a large import, it compared every `r` with every bank row of the budget, which took minutes. So `same` only marks the
 * duplicates: a WHERE next to the FULL JOIN would make it an inner join again.
 */
export async function listDuplicatePairs(db: Queryable, budgetId: string): Promise<DuplicatePairSql[]> {
  const r = await db.query<DuplicatePairSql>(
    `WITH r AS MATERIALIZED (
       SELECT r.id, r.account_id, r.amount, r.date, r.payee_id, r.transfer_account_id, r.reconciliation_transfer,
              r.transfer_transaction_id IS NULL AS waits, ${insideBudget('r', 'r.transfer_account_id')} AS inside
         FROM transactions r WHERE ${IS_NOT_FROM_BANK}),
     k AS MATERIALIZED (
       SELECT k.id, k.account_id, k.amount, k.date, k.payee_id, k.category_id, k.transfer_account_id, ${UNDECIDED} AS undecided
         FROM transactions k WHERE ${IS_BANK_ROW_ALONE}),
     same AS MATERIALIZED (
       SELECT r.id, r.account_id, r.amount, r.date, r.payee_id, r.transfer_account_id, r.reconciliation_transfer, r.waits,
              CASE WHEN r.inside THEN k.category_id END AS loses_category_id, k.id AS bank_id, k.date AS bank_date, k.payee_id AS bank_payee_id,
              ${belongTogether('k.undecided', '$2')} AS is_duplicate
         FROM r FULL JOIN k ON k.account_id = r.account_id AND k.amount = r.amount)
     SELECT CASE WHEN d.reconciliation_transfer THEN 'created' ELSE 'by_hand' END AS source,
            d.account_id,
            a.name AS account_name,
            d.id AS reconciliation_id,
            d.date::text AS reconciliation_date,
            d.amount::text AS reconciliation_amount,
            d.payee_id AS reconciliation_payee_id,
            pr.name AS reconciliation_payee_name,
            d.bank_id,
            d.bank_date::text AS bank_date,
            d.amount::text AS bank_amount,
            d.bank_payee_id,
            pk.name AS bank_payee_name,
            d.transfer_account_id AS other_account_id,
            oa.name AS other_account_name,
            d.waits AS other_side_waits,
            d.loses_category_id
       FROM same d
       JOIN accounts a ON a.id = d.account_id
       LEFT JOIN payees pr ON pr.id = d.payee_id AND pr.budget_id = $1
       LEFT JOIN payees pk ON pk.id = d.bank_payee_id AND pk.budget_id = $1
       LEFT JOIN accounts oa ON oa.id = d.transfer_account_id AND oa.budget_id = $1
      WHERE d.is_duplicate
        AND NOT EXISTS (
          SELECT 1 FROM duplicate_steps s
           WHERE s.budget_id = $1
             AND s.reconciliation_id = d.id
             AND s.bank_transaction_id = d.bank_id
             AND s.kind = 'dismiss'
             AND s.undone_at IS NULL
        )
      ORDER BY ABS(d.bank_date - d.date), d.date DESC, d.id, d.bank_date DESC, d.bank_id`,
    [budgetId, TRANSFER_PAIR_DAYS],
  );
  return r.rows;
}

/** Are these two rows (still) a potential duplicate, dismissed or not? Lock them and the transfer's other side first. */
export async function isDuplicatePair(db: Queryable, budgetId: string, reconciliationId: string, bankTransactionId: string): Promise<boolean> {
  const r = await db.query(
    `SELECT 1 FROM transactions r JOIN transactions k ON k.account_id = r.account_id AND k.amount = r.amount
      WHERE r.id = $3 AND k.id = $4 AND ${IS_NOT_FROM_BANK} AND ${IS_BANK_ROW_ALONE} AND ${belongTogether(UNDECIDED, '$2')}`,
    [budgetId, TRANSFER_PAIR_DAYS, reconciliationId, bankTransactionId],
  );
  return r.rows.length > 0;
}

// ---- decisions (budget-slqx) ------------------------------------------------

/** One transaction row as the decisions need it, with the fields they lock and restore. */
export interface DuplicateTxnSql {
  id: string;
  account_id: string;
  date: string;
  amount: string;
  cleared: 'cleared' | 'uncleared' | 'reconciled';
  payee_id: string | null;
  category_id: string | null;
  transfer_account_id: string | null;
  transfer_transaction_id: string | null;
  reconciliation_transfer: boolean;
  deleted: boolean;
  upcoming: boolean;
  import_id: string | null;
  import_payee_name: string | null;
  memo: string | null;
  flag_color: string | null;
  flag_name: string | null;
}

export async function getDuplicateTransaction(
  db: Queryable,
  budgetId: string,
  id: string,
  lock = false,
): Promise<DuplicateTxnSql | undefined> {
  const r = await db.query<DuplicateTxnSql>(
    `SELECT id, account_id, date::text AS date, amount::text AS amount, cleared, payee_id, category_id,
            transfer_account_id, transfer_transaction_id, reconciliation_transfer, deleted, upcoming,
            import_id, import_payee_name, memo, flag_color, flag_name
       FROM transactions WHERE id = $1 AND budget_id = $2${lock ? ' FOR UPDATE' : ''}`,
    [id, budgetId],
  );
  return r.rows[0];
}

export type DuplicateStepKind = 'keep' | 'dismiss';

/** The memo and flag "keep the bank row" copied to the bank row; null where it wrote nothing. */
export interface WrittenByKeep {
  written_memo: string | null;
  written_flag_color: string | null;
  written_flag_name: string | null;
}

export interface DuplicateStepSql extends WrittenByKeep {
  id: string;
  kind: DuplicateStepKind;
  reconciliation_id: string;
  bank_transaction_id: string;
  other_transaction_id: string | null;
  snapshot: unknown;
  undone: boolean;
}

export interface KeepRowSnapshot {
  id: string;
  account_id: string;
  transfer_account_id: string | null;
  transfer_transaction_id: string | null;
  payee_id: string | null;
  category_id: string | null;
}

/** What "keep the bank row" changed, so one undo puts every row, mark, shadow and link back. */
export interface KeepSnapshot {
  version: 1;
  reconciliation: KeepRowSnapshot & { amount: string; cleared: DuplicateTxnSql['cleared'] };
  /** `mark_before`: the mark before a "not a transfer" one; steps from before 0031 have none. */
  bank: KeepRowSnapshot & { mark: string | null; mark_before?: string | null; hint: string | null; shadow_blocked: boolean | null };
  /** Null when the created row waited for its other side. */
  other: KeepRowSnapshot | null;
  links: TransferLinkSql[];
}

export async function insertDuplicateStep(
  db: Queryable,
  budgetId: string,
  step: {
    kind: DuplicateStepKind;
    reconciliationId: string;
    bankTransactionId: string;
    otherTransactionId: string | null;
    snapshot: KeepSnapshot | null;
    written?: WrittenByKeep;
  },
): Promise<string> {
  const r = await db.query<{ id: string }>(
    `INSERT INTO duplicate_steps (budget_id, kind, reconciliation_id, bank_transaction_id, other_transaction_id, snapshot,
                                  written_memo, written_flag_color, written_flag_name)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
    [
      budgetId, step.kind, step.reconciliationId, step.bankTransactionId, step.otherTransactionId, step.snapshot,
      step.written?.written_memo ?? null, step.written?.written_flag_color ?? null, step.written?.written_flag_name ?? null,
    ],
  );
  return r.rows[0]!.id;
}

export async function getDuplicateStep(
  db: Queryable,
  budgetId: string,
  id: string,
  lock = false,
): Promise<DuplicateStepSql | undefined> {
  const r = await db.query<DuplicateStepSql>(
    `SELECT id, kind, reconciliation_id, bank_transaction_id, other_transaction_id, snapshot,
            written_memo, written_flag_color, written_flag_name, undone_at IS NOT NULL AS undone
       FROM duplicate_steps WHERE id = $1 AND budget_id = $2${lock ? ' FOR UPDATE' : ''}`,
    [id, budgetId],
  );
  return r.rows[0];
}

export async function liveDismissStepId(
  db: Queryable,
  budgetId: string,
  reconciliationId: string,
  bankTransactionId: string,
): Promise<string | undefined> {
  const r = await db.query<{ id: string }>(
    `SELECT id FROM duplicate_steps
      WHERE budget_id = $1 AND reconciliation_id = $2 AND bank_transaction_id = $3
        AND kind = 'dismiss' AND undone_at IS NULL
      ORDER BY created_at DESC, id LIMIT 1`,
    [budgetId, reconciliationId, bankTransactionId],
  );
  return r.rows[0]?.id;
}

export async function markDuplicateStepUndone(db: Queryable, budgetId: string, id: string): Promise<void> {
  await db.query('UPDATE duplicate_steps SET undone_at = now() WHERE budget_id = $1 AND id = $2', [budgetId, id]);
}

/** Give the bank row the category, memo and flag it takes over from the row that is deleted; null leaves the field as it is. */
export async function writeTakenOver(db: Queryable, id: string, categoryId: string | null, written: WrittenByKeep): Promise<void> {
  await db.query(
    `UPDATE transactions SET category_id = COALESCE($2, category_id), memo = COALESCE($3, memo),
            flag_color = COALESCE($4, flag_color), flag_name = COALESCE($5, flag_name) WHERE id = $1`,
    [id, categoryId, written.written_memo, written.written_flag_color, written.written_flag_name],
  );
}

/** Take the memo and the flag `keep` wrote off the bank row again, each only when it is still what was written. */
export async function clearTakenOver(db: Queryable, id: string, written: WrittenByKeep): Promise<void> {
  await db.query('UPDATE transactions SET memo = NULL WHERE id = $1 AND memo = $2', [id, written.written_memo]);
  await db.query(
    `UPDATE transactions SET flag_color = NULL, flag_name = NULL
      WHERE id = $1 AND COALESCE($2, $3) IS NOT NULL AND flag_color IS NOT DISTINCT FROM $2 AND flag_name IS NOT DISTINCT FROM $3`,
    [id, written.written_flag_color, written.written_flag_name],
  );
}

/** Put the rows "keep the bank row" changed back to their recorded state. */
export async function restoreKeepRows(db: Queryable, budgetId: string, snapshot: KeepSnapshot): Promise<void> {
  const restore = async (row: KeepRowSnapshot, deleted: boolean | null) => {
    if (deleted === null) {
      await db.query(
        `UPDATE transactions
            SET transfer_account_id = $3, transfer_transaction_id = $4, payee_id = $5, category_id = $6
          WHERE id = $1 AND budget_id = $2`,
        [row.id, budgetId, row.transfer_account_id, row.transfer_transaction_id, row.payee_id, row.category_id],
      );
    } else {
      await db.query(
        `UPDATE transactions
            SET transfer_account_id = $3, transfer_transaction_id = $4, payee_id = $5, category_id = $6, deleted = $7
          WHERE id = $1 AND budget_id = $2`,
        [row.id, budgetId, row.transfer_account_id, row.transfer_transaction_id, row.payee_id, row.category_id, deleted],
      );
    }
  };
  await restore(snapshot.reconciliation, false);
  await restore(snapshot.bank, null);
  if (snapshot.other) await restore(snapshot.other, null);
}
