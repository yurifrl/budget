/** Read-only check of the stored account balances against the transactions they are the sum of. */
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
