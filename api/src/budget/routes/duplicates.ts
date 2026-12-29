/**
 * Potential duplicates (budget-slqx): a reconciliation transfer created at a
 * person's request and a real imported row in the same account that looks like
 * the same money. Rules live in domain/duplicates.ts, SQL in store/duplicates.ts.
 */
import { pool } from '../../core/db';
import { implement } from '../../core/operation';
import {
  duplicatesDismiss,
  duplicatesKeepBankRow,
  duplicatesList,
  duplicatesUndo,
} from '@shared/contracts/budget';
import { dismissDuplicate, keepDuplicateBankRow, listDuplicates, undoDuplicate } from '../domain/duplicates';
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
