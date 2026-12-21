/**
 * Which of a payee's rows are WAITING for an answer (budget-oe8f). One rule per
 * kind, and it is the rule the Categorize page already reads: the category
 * queue's ({@link NEEDS_CATEGORY_WHERE}) and the Transfers section's
 * ({@link TRANSFER_ASKABLE_WHERE}). A payee answer fills exactly these rows, so
 * "28 rows waiting" on the page and "28 filled" by the answer are the same 28.
 *
 * Both return every waiting row of ONE payee, oldest first (a payee's rows, not
 * a budget's), so the caller can cap a step and still report exactly how many
 * are left over.
 */
import type { Queryable } from '../core/db';

import { TRANSFER_WINDOW_DAYS } from './run-store';
import { NEEDS_CATEGORY_FROM, NEEDS_CATEGORY_WHERE, TRANSFER_ASKABLE_WHERE, matcherRowIds, pendingTransferIds } from './store';

/**
 * The payee's live rows the category queue shows as waiting for a category.
 * Rows the transfer matcher holds are left out, exactly as the queue leaves
 * them out: they are the Transfers section's business.
 */
export async function payeeRowsWaitingForCategory(db: Queryable, budgetId: string, payeeId: string): Promise<string[]> {
  const pending = await pendingTransferIds(db, budgetId);
  const { rows } = await db.query<{ id: string }>(
    `select t.id ${NEEDS_CATEGORY_FROM} ${NEEDS_CATEGORY_WHERE} and t.payee_id = $3
      order by t.date, t.id`,
    [budgetId, pending, payeeId],
  );
  return rows.map((r) => r.id);
}

/**
 * The category answer each of these freshly imported rows takes (budget-oe8f):
 * a row the Categorize queue would still count as waiting, whose payee has a
 * live category answer. The queue's own rule is reused ({@link NEEDS_CATEGORY_FROM}
 * + {@link NEEDS_CATEGORY_WHERE}) with the rows the matcher holds excluded as
 * the queue excludes them; a category already on the row (from the import file)
 * wins, and splits, transfers and inflows yield nothing.
 */
export async function payeeAnswerCategoriesForRows(
  db: Queryable,
  budgetId: string,
  transactionIds: readonly string[],
): Promise<{ transaction_id: string; category_id: string }[]> {
  if (transactionIds.length === 0) return [];
  const matcherRows = await matcherRowIds(db, budgetId);
  const { rows } = await db.query<{ transaction_id: string; category_id: string }>(
    `select t.id as transaction_id, p.default_category_id as category_id
       ${NEEDS_CATEGORY_FROM}
       ${NEEDS_CATEGORY_WHERE}
       and t.payee_id is not null
       and p.deleted = false
       and p.transfer_rule is null
       and p.default_category_id is not null
       and exists (
         select 1 from public.categories c
          where c.id = p.default_category_id and c.budget_id = $1 and c.deleted = false
       )
       and t.id = any($3::text[])
     order by t.date, t.id`,
    [budgetId, matcherRows, transactionIds],
  );
  return rows;
}

/**
 * The payee's live rows waiting as one side of a transfer. The rows the matcher
 * already holds are NOT excluded here (the `$2` the queue passes to send them
 * to the Transfers tab): they are precisely the rows a transfer answer pairs.
 */
export async function payeeRowsWaitingForTransfer(db: Queryable, budgetId: string, payeeId: string): Promise<string[]> {
  const { rows } = await db.query<{ id: string }>(
    `select t.id ${NEEDS_CATEGORY_FROM} ${TRANSFER_ASKABLE_WHERE('$4')} and t.payee_id = $3
      order by t.date, t.id`,
    [budgetId, [], payeeId, TRANSFER_WINDOW_DAYS],
  );
  return rows.map((r) => r.id);
}
