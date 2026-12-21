/**
 * Budget store: potential duplicates (budget-slqx). SQL only; every function
 * takes a Queryable and every statement is scoped by budget_id.
 */
import type { Queryable } from '../../core/db';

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
 * Pairs with a live dismissal are hidden.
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
