/** Read-only checks: stored account balances against the transactions they are the sum of, and the two sides of each transfer. */
import type { Queryable } from '../../core/db';

/** An account whose stored balances are not what its transactions add up to (milliunits). */
export interface BalanceDrift {
  budget_id: string;
  account_id: string;
  name: string;
  closed: boolean;
  cleared: number;
  uncleared: number;
  ledger_cleared: number;
  ledger_uncleared: number;
}

/**
 * The accounts that differ, by the rule of `recomputeAccountBalances`: live rows that are not scheduled, reconciled counted as
 * cleared. One statement, so a write in progress is seen whole or not at all. A working balance typed by hand
 * (budget_accounts_update) is a difference too: it books no transaction and leaves no record, so it cannot be told apart.
 */
export async function findBalanceDrift(db: Queryable, budgetId?: string): Promise<BalanceDrift[]> {
  const { rows } = await db.query<BalanceDrift>(
    `SELECT a.budget_id, a.id AS account_id, a.name, a.closed,
            a.cleared_balance AS cleared, a.uncleared_balance AS uncleared,
            l.cleared AS ledger_cleared, l.uncleared AS ledger_uncleared
       FROM accounts a
       CROSS JOIN LATERAL (
         SELECT coalesce(sum(t.amount) FILTER (WHERE t.cleared <> 'uncleared'), 0)::bigint AS cleared,
                coalesce(sum(t.amount) FILTER (WHERE t.cleared = 'uncleared'), 0)::bigint AS uncleared
           FROM transactions t
          WHERE t.account_id = a.id AND NOT t.deleted AND NOT t.upcoming) l
      WHERE NOT a.deleted AND ($1::text IS NULL OR a.budget_id = $1)
        AND (a.cleared_balance <> l.cleared OR a.uncleared_balance <> l.uncleared)
      ORDER BY a.budget_id, a.id`,
    [budgetId ?? null],
  );
  return rows;
}

/** A transfer whose two live sides do not cancel out (milliunits). */
export interface UnequalTransfer {
  budget_id: string;
  transaction_id: string;
  other_id: string;
  amount: number;
  other_amount: number;
}

/** The transfers, once each, whose two sides both exist and are not equal and opposite. */
export async function findUnequalTransfers(db: Queryable, budgetId?: string): Promise<UnequalTransfer[]> {
  const { rows } = await db.query<UnequalTransfer>(
    `SELECT t.budget_id, t.id AS transaction_id, o.id AS other_id, t.amount, o.amount AS other_amount
       FROM transactions t
       JOIN transactions o ON o.id = t.transfer_transaction_id AND o.budget_id = t.budget_id
      WHERE NOT t.deleted AND NOT o.deleted AND t.amount <> -o.amount
        AND (t.id < o.id OR o.transfer_transaction_id IS DISTINCT FROM t.id)
        AND ($1::text IS NULL OR t.budget_id = $1)
      ORDER BY t.budget_id, t.id`,
    [budgetId ?? null],
  );
  return rows;
}
