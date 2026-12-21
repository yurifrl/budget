import type { Queryable } from '../../core/db';
import { payeeAnswerOf, type PayeeAnswerColumns } from '@shared/domain/payees';

import { payeeAnswerCategoriesForRows } from '../store/category-rules';
import { applyPayeeCategories } from '../store/transactions';

/**
 * The category a new row of this payee is born with: the payee's standing
 * answer (budget-oe8f), when that answer is a category and the category is
 * still live. A transfer answer carries no category, and a payee with no
 * answer leaves the row waiting.
 *
 * There is no inference from history any more: a category appears on a row
 * only because the person said so once, on the payee. Shared by the
 * transaction-create path, the payee-edit path and the add-transaction
 * preselect route.
 */
export async function answerCategoryForPayee(
  client: Queryable,
  budgetId: string,
  payeeId: string | null,
): Promise<string | null> {
  if (!payeeId) return null;
  const payee = await client.query<PayeeAnswerColumns>(
    `SELECT default_category_id, transfer_rule, transfer_rule_account_id
       FROM payees WHERE id = $1 AND budget_id = $2`,
    [payeeId, budgetId],
  );
  const row = payee.rows[0];
  if (!row) return null;
  const answer = payeeAnswerOf(row);
  if (answer?.kind !== 'category') return null;
  // A tombstoned category must not resurrect onto new transactions.
  const live = await client.query('SELECT 1 FROM categories WHERE id = $1 AND budget_id = $2 AND deleted = false', [
    answer.category_id,
    budgetId,
  ]);
  return live.rowCount ? answer.category_id : null;
}

/**
 * Give freshly imported or synced rows their payee's standing category answer
 * (budget-oe8f), but only where the Categorize queue would still count them as
 * waiting: the shared queue rule ({@link payeeAnswerCategoriesForRows}) names
 * the rows, and this writes just the categories it names.
 */
export async function applyPayeeCategoryAnswer(
  client: Queryable,
  budgetId: string,
  transactionIds: readonly string[],
): Promise<void> {
  if (transactionIds.length === 0) return;
  const rows = await payeeAnswerCategoriesForRows(client, budgetId, transactionIds);
  await applyPayeeCategories(client, budgetId, rows);
}
