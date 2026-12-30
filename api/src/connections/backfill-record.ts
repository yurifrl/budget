/**
 * Which budgets the full backfill of the typed bank columns has gone through (`one_time_jobs`, migration 0020). Until it has,
 * a row imported before a column existed has its value in the JSON only, and `sidesFromJson` reads it from there.
 */
import type { Queryable } from '../core/db';

/** Raise the number to have every database go over all its rows once more. */
const FULL_BACKFILL = 'bank-identity-backfill-all-3';

/** One budget's record, or with null the one of the whole database: also true of budgets created later, whose rows never lacked a column. */
const nameOf = (budgetId: string | null): string => (budgetId === null ? FULL_BACKFILL : `${FULL_BACKFILL}:${budgetId}`);

/** Whether the backfill has finished for a budget; `budget` is an SQL expression. */
export const backfillDoneSql = (budget: string): string =>
  `EXISTS (SELECT 1 FROM one_time_jobs WHERE name IN ('${FULL_BACKFILL}', '${FULL_BACKFILL}:' || ${budget}))`;

export async function isBackfillDone(db: Queryable, budgetId: string | null): Promise<boolean> {
  const names = [...new Set([nameOf(null), nameOf(budgetId)])];
  return ((await db.query('SELECT 1 FROM one_time_jobs WHERE name = ANY($1::text[])', [names])).rowCount ?? 0) > 0;
}

/** Budgets with rows of a bank the backfill has not gone through. */
export async function budgetsNotFilled(db: Queryable): Promise<string[]> {
  const res = await db.query<{ budget_id: string }>(
    `SELECT b.budget_id FROM (SELECT DISTINCT budget_id FROM connection_transactions) b WHERE NOT ${backfillDoneSql('b.budget_id')} ORDER BY 1`,
  );
  return res.rows.map((row) => row.budget_id);
}

export async function recordBackfill(db: Queryable, budgetId: string | null, result: object = {}): Promise<void> {
  await db.query('INSERT INTO one_time_jobs (name, result) VALUES ($1, $2) ON CONFLICT (name) DO NOTHING', [nameOf(budgetId), result]);
}

/** A copy of production replaced this budget's rows, perhaps with ones not filled there yet: the next worker start goes over them. */
export async function forgetBackfill(db: Queryable, budgetId: string): Promise<void> {
  await db.query('DELETE FROM one_time_jobs WHERE name = ANY($1::text[])', [[nameOf(null), nameOf(budgetId)]]);
}
