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
import { NEEDS_CATEGORY_FROM, NEEDS_CATEGORY_WHERE, TRANSFER_ASKABLE_WHERE, pendingTransferIds } from './store';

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
