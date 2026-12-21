/**
 * Potential duplicates (budget-slqx): a reconciliation transfer created at a
 * person's request and a real imported row in the same account that looks like
 * the same money. The person keeps the bank row or says they are not the same;
 * both decisions are undoable.
 */
import { z } from '../../zod';

import { defineOperation, EXPOSE_ALL } from '../../operation-contract';
import { budgetId } from './schemas';
import { duplicatePairSchema } from './outputs';

export const duplicatesList = defineOperation({
  name: 'budget_duplicates_list',
  description:
    "Potential duplicates: each live reconciliation transfer next to every real imported row in the same account with the same signed amount within the transfer window, closest date first, with both rows' dates, amounts, payees, bank texts and the transfer's other account. Pairs the person dismissed are hidden.",
  input: z.object({ budget_id: budgetId }),
  output: z.array(duplicatePairSchema),
  method: 'GET',
  path: '/duplicates',
  kind: 'read',
  expose: EXPOSE_ALL,
});
