/**
 * Potential duplicates (budget-slqx, budget-ylp1): the same money twice, once
 * from the bank and once not. Two kinds: one side of a transfer (created by
 * the app or entered by hand) next to an imported row in the same account, and
 * a whole transfer entered by hand next to the bank's own two linked rows
 * (budget-cxvi). The person keeps the bank's or says they are not the same;
 * every decision is undoable.
 */
import { z } from '../../zod';

import { defineOperation, EXPOSE_ALL } from '../../operation-contract';
import { budgetId, idSchema } from './schemas';
import { doubleTransferSchema, duplicatePairSchema, duplicateStepResultSchema, duplicateUndoResultSchema } from './outputs';

const pairInput = z.object({
  budget_id: budgetId,
  reconciliation_id: idSchema,
  bank_transaction_id: idSchema,
});

export const duplicatesList = defineOperation({
  name: 'budget_duplicates_list',
  description:
    "Potential duplicates: each transfer side that is not from the bank nor reconciled (`source`: created by the app, or entered by hand) next to every real imported row in the same account with the same signed amount up to 7 days apart that is not a transfer yet, closest date first, with both rows' dates, amounts, payees, bank texts, their account, the transfer's other account, whether its other side is not there yet (`other_side_waits`), and the category the bank row would lose (`loses_category_id`). `reconciliation` is the row that is not from the bank. Pairs the person dismissed are hidden.",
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
    "Keep the real bank row of a potential duplicate: it takes the place of the row that is not from the bank in the link to the same other leg (or waits for the same account when that leg is not there), that row is deleted (balances follow) and the swap is recorded as one undoable step. The deleted row's memo and flag go to the bank row where that has none, and so does the category next to an account outside the budget; `loses_memo` in the list says that both have a memo and the bank row's stays. 404 `duplicate_pair_changed` when the two are no potential duplicate any more.",
  input: pairInput,
  output: duplicateStepResultSchema,
  method: 'POST',
  path: '/duplicates/keep-bank-row',
  status: 200,
  kind: 'write',
  expose: EXPOSE_ALL,
});

export const duplicatesDoublesList = defineOperation({
  name: 'budget_duplicates_doubles_list',
  description:
    'Double transfers: each transfer entered by hand (two linked rows, neither from the bank) next to the same transfer from the bank (two linked imported rows) between the same accounts, in the same direction, with the same amount and each side up to 7 days apart. The money counts twice. One item per transfer entered by hand, with the closest one from the bank. `loses_category_id` and `loses_memo` say what keeping the bank transfer would lose. Transfers with a reconciled or split row entered by hand are not listed. Those the person dismissed are hidden.',
  input: z.object({ budget_id: budgetId }),
  output: z.array(doubleTransferSchema),
  method: 'GET',
  path: '/duplicates/doubles',
  kind: 'read',
  expose: EXPOSE_ALL,
});

export const duplicatesKeepBankTransfer = defineOperation({
  name: 'budget_duplicates_keep_bank_transfer',
  description:
    'Keep the bank transfer of a double transfer: both rows entered by hand are deleted (balances follow), recorded as one undoable step. The bank row of each side gets the memo and the flag of the row entered by hand where it has none, and next to an account outside the budget the category; nothing else on the bank rows changes. Send the two money-out rows. 404 `duplicate_pair_changed` when it is no double transfer any more.',
  input: z.object({
    budget_id: budgetId,
    /** `by_hand.out_transaction_id` of the item. */
    by_hand_out_id: idSchema,
    /** `bank.out_transaction_id` of the item. */
    bank_out_id: idSchema,
  }),
  output: duplicateStepResultSchema,
  method: 'POST',
  path: '/duplicates/keep-bank-transfer',
  status: 200,
  kind: 'write',
  expose: EXPOSE_ALL,
});

export const duplicatesDismiss = defineOperation({
  name: 'budget_duplicates_dismiss',
  description:
    "Not the same: hide a potential duplicate pair from the list, recorded as one undoable step. No row changes. For a double transfer, send the money-out rows: `reconciliation_id` = `by_hand.out_transaction_id`, `bank_transaction_id` = `bank.out_transaction_id`. 404 `duplicate_pair_changed` when the two are no potential duplicate any more.",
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
  description: 'Take back one potential-duplicates decision (keep the bank row, keep the bank transfer or dismiss the pair). `undone` is false when it was taken back before or the rows changed since; `reason` says which.',
  input: z.object({ budget_id: budgetId, step_id: idSchema }),
  output: duplicateUndoResultSchema,
  method: 'POST',
  path: '/duplicates/undo',
  status: 200,
  kind: 'write',
  expose: EXPOSE_ALL,
});
