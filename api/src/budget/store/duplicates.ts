/**
 * Budget store: potential duplicates (budget-slqx). SQL only; every function
 * takes a Queryable and every statement is scoped by budget_id.
 */
import type { Queryable } from '../../core/db';
import type { TransferLinkSql } from './transfers';

export interface DuplicatePairSql {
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
}

/**
 * Live reconciliation rows next to each real imported row of the same account
 * with the same signed amount inside the transfer window, closest date first.
 * Pairs with a live dismissal are hidden. A reconciliation row that waits for
 * its other side (budget-hl7l) is listed like any other.
 */
export async function listDuplicatePairs(
  db: Queryable,
  budgetId: string,
  maxDaysApart: number,
): Promise<DuplicatePairSql[]> {
  const r = await db.query<DuplicatePairSql>(
    `SELECT r.id AS reconciliation_id,
            r.date::text AS reconciliation_date,
            r.amount::text AS reconciliation_amount,
            r.payee_id AS reconciliation_payee_id,
            pr.name AS reconciliation_payee_name,
            k.id AS bank_id,
            k.date::text AS bank_date,
            k.amount::text AS bank_amount,
            k.payee_id AS bank_payee_id,
            pk.name AS bank_payee_name,
            r.transfer_account_id AS other_account_id,
            oa.name AS other_account_name
       FROM transactions r
       JOIN accounts a ON a.id = r.account_id AND a.budget_id = r.budget_id AND NOT a.deleted
       JOIN transactions k ON k.budget_id = r.budget_id
        AND k.account_id = r.account_id
        AND k.id <> r.id
        AND NOT k.deleted
        AND NOT k.upcoming
        AND NOT k.reconciliation_transfer
        AND k.amount = r.amount
        AND k.transfer_account_id IS NULL
        AND k.transfer_transaction_id IS NULL
        AND (k.import_id IS NOT NULL
             OR EXISTS (SELECT 1 FROM connection_transactions ct WHERE ct.transaction_id = k.id))
        AND ABS(k.date - r.date) <= $2::int
       LEFT JOIN payees pr ON pr.id = r.payee_id AND pr.budget_id = r.budget_id
       LEFT JOIN payees pk ON pk.id = k.payee_id AND pk.budget_id = k.budget_id
       LEFT JOIN accounts oa ON oa.id = r.transfer_account_id AND oa.budget_id = r.budget_id
      WHERE r.budget_id = $1
        AND NOT r.deleted
        AND NOT r.upcoming
        AND r.reconciliation_transfer = true
        AND r.transfer_account_id IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM duplicate_steps d
           WHERE d.budget_id = r.budget_id
             AND d.reconciliation_id = r.id
             AND d.bank_transaction_id = k.id
             AND d.kind = 'dismiss'
             AND d.undone_at IS NULL
        )
      ORDER BY ABS(k.date - r.date), r.date DESC, r.id, k.date DESC, k.id`,
    [budgetId, maxDaysApart],
  );
  return r.rows;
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
            import_id, import_payee_name
       FROM transactions WHERE id = $1 AND budget_id = $2${lock ? ' FOR UPDATE' : ''}`,
    [id, budgetId],
  );
  return r.rows[0];
}

export type DuplicateStepKind = 'keep' | 'dismiss';

export interface DuplicateStepSql {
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
  },
): Promise<string> {
  const r = await db.query<{ id: string }>(
    `INSERT INTO duplicate_steps (budget_id, kind, reconciliation_id, bank_transaction_id, other_transaction_id, snapshot)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
    [budgetId, step.kind, step.reconciliationId, step.bankTransactionId, step.otherTransactionId, step.snapshot],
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
    `SELECT id, kind, reconciliation_id, bank_transaction_id, other_transaction_id, snapshot, undone_at IS NOT NULL AS undone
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
