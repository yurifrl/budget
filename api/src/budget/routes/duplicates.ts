/**
 * Potential duplicates (budget-slqx, budget-ylp1, budget-cxvi): a row or a whole
 * transfer that is not from the bank next to imported rows that look like the
 * same money. Rules live in domain/duplicates.ts, SQL in store/duplicates.ts.
 */
import { pool } from '../../core/db';
import { implement } from '../../core/operation';
import {
  duplicatesDismiss,
  duplicatesDoublesList,
  duplicatesKeepBankRow,
  duplicatesKeepBankTransfer,
  duplicatesList,
  duplicatesUndo,
} from '@shared/contracts/budget';
import { dismissDuplicate, keepBankTransfer, keepDuplicateBankRow, listDoubles, listDuplicates, undoDuplicate } from '../domain/duplicates';
import { budgetRouter } from '../router';
import { withImportLock } from '../store/rename-apply';

export const operations = [
  implement(duplicatesList, async (_c, { budget_id }) => listDuplicates(pool, budget_id)),

  implement(duplicatesKeepBankRow, async (_c, { budget_id, reconciliation_id, bank_transaction_id }) => ({
    step_id: await withImportLock(pool, budget_id, async (client) => {
      const res = await keepDuplicateBankRow(client, budget_id, {
        reconciliationId: reconciliation_id,
        bankTransactionId: bank_transaction_id,
      });
      return res.step_id;
    }),
  })),

  implement(duplicatesDoublesList, async (_c, { budget_id }) => listDoubles(pool, budget_id)),

  implement(duplicatesKeepBankTransfer, async (_c, { budget_id, by_hand_out_id, bank_out_id }) =>
    withImportLock(pool, budget_id, (client) => keepBankTransfer(client, budget_id, { handOutId: by_hand_out_id, bankOutId: bank_out_id })),
  ),

  implement(duplicatesDismiss, async (_c, { budget_id, reconciliation_id, bank_transaction_id }) => ({
    step_id: await withImportLock(pool, budget_id, async (client) => {
      const res = await dismissDuplicate(client, budget_id, {
        reconciliationId: reconciliation_id,
        bankTransactionId: bank_transaction_id,
      });
      return res.step_id;
    }),
  })),

  implement(duplicatesUndo, async (_c, { budget_id, step_id }) =>
    withImportLock(pool, budget_id, (client) => undoDuplicate(client, budget_id, step_id)),
  ),
];

export default budgetRouter('/duplicates', operations);
