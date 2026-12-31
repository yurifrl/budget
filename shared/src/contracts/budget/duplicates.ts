/**
 * Potential duplicates (budget-slqx): a reconciliation transfer created at a
 * person's request and a real imported row in the same account that looks like
 * the same money. The person keeps the bank row or says they are not the same;
 * both decisions are undoable.
 */
import { z } from '../../zod';

import { defineOperation, EXPOSE_ALL } from '../../operation-contract';
import { budgetId, idSchema } from './schemas';
import { duplicatePairSchema, duplicateStepResultSchema, duplicateUndoResultSchema } from './outputs';

const pairInput = z.object({
  budget_id: budgetId,
  reconciliation_id: idSchema,
  bank_transaction_id: idSchema,
});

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

export const duplicatesKeepBankRow = defineOperation({
  name: 'budget_duplicates_keep_bank_row',
  description:
    "Keep the real bank row of a potential duplicate: it takes the reconciliation transfer's place in the link to the same other leg (or waits for the same account when that leg is not there), the created reconciliation row is deleted (balances follow) and the swap is recorded as one undoable step.",
  input: pairInput,
  output: duplicateStepResultSchema,
  method: 'POST',
  path: '/duplicates/keep-bank-row',
  status: 200,
  kind: 'write',
  expose: EXPOSE_ALL,
});

export const duplicatesDismiss = defineOperation({
  name: 'budget_duplicates_dismiss',
  description:
    'Not the same: hide a potential duplicate pair from the list, recorded as one undoable step. Neither row changes.',
  input: pairInput,
  output: duplicateStepResultSchema,
  method: 'POST',
  path: '/duplicates/dismiss',
  status: 200,
  kind: 'write',
  expose: EXPOSE_ALL,
});

export const duplicatesUndo = defineOperation({
  name: 'budget_duplicates_undo',
  description: 'Take back one potential-duplicates decision (keep the bank row or dismiss the pair).',
  input: z.object({ budget_id: budgetId, step_id: idSchema }),
  output: duplicateUndoResultSchema,
  method: 'POST',
  path: '/duplicates/undo',
  status: 200,
  kind: 'write',
  expose: EXPOSE_ALL,
});
