/**
 * Budgets with imported rows whose typed bank columns nobody filled. The backfill that read them from the bank JSON is gone
 * (budget-wsl8), so a database it never went through keeps empty columns, and nothing else would say so.
 */
import type { Queryable } from '../core/db';

/** What the last release with the backfill recorded in `one_time_jobs` when it was done: alone for a database, `:<budget id>` for a budget. */
export const FILLED = 'bank-identity-backfill-all-3';
/** The last migration that added a column the backfill filled. Rows stored after it have every column from the start. */
const LAST_COLUMNS = '0029_sent_counterparty.sql';

export async function findUnfilledBudgets(db: Queryable): Promise<string[]> {
  const { rows } = await db.query<{ budget_id: string }>(
    `SELECT DISTINCT t.budget_id FROM transactions t
      WHERE NOT EXISTS (SELECT 1 FROM one_time_jobs WHERE name = $1)
        AND t.import_id IS NOT NULL AND t.created_at < (SELECT applied_at FROM schema_migrations WHERE filename = $2)
        AND NOT EXISTS (SELECT 1 FROM one_time_jobs j WHERE j.name = $1 || ':' || t.budget_id)
      ORDER BY 1`,
    [FILLED, LAST_COLUMNS],
  );
  return rows.map((row) => row.budget_id);
}

/** Null when there is nothing to say. */
export const unfilledWarning = (budgets: readonly string[]): string | null =>
  budgets.length === 0
    ? null
    : `BANK DATA MISSING: rows of ${budgets.length} budgets were imported before their bank columns existed and were never filled: ${budgets.join(', ')}. ` +
      'Run the worker of the last release before budget-wsl8 on this database until its log says "one-time full bank identity backfill" (15 minutes after it starts), then this one.';
