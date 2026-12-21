/**
 * budgetApi slice: potential duplicates (budget-slqx): reconciliation transfers
 * next to the real bank rows that look like the same money, and their keep /
 * dismiss / undo decisions. Injected into the one `budgetApi` (see ../api.ts).
 */
import { contractRequest } from '@shared/contract-request';
import {
  duplicatesDismiss,
  duplicatesKeepBankRow,
  duplicatesList,
  duplicatesUndo,
} from '@shared/contracts/budget';
import type { OperationOutput } from '@shared/operation-contract';
import type { BudgetScope } from './base';
import { categorizeApi } from './categorize';

export type DuplicatePair = OperationOutput<typeof duplicatesList>[number];
export type DuplicateStepResult = OperationOutput<typeof duplicatesKeepBankRow>;
export type DuplicateUndoResult = OperationOutput<typeof duplicatesUndo>;

const DUPLICATE_WRITE_TAGS = ['Transactions', 'Accounts', 'Payees', 'Categorize', 'CategorizeRun'] as const; // eslint-disable-line budget-i18n/no-untranslated-string -- cache tag names, not UI text
const duplicateWrite = (budgetId: string) => DUPLICATE_WRITE_TAGS.map((type) => ({ type, id: budgetId }));

export const duplicatesApi = categorizeApi.injectEndpoints({
  endpoints: (b) => ({
    /** Live reconciliation transfers next to real imported rows in the same account, closest date first. */
    getDuplicates: b.query<DuplicatePair[], BudgetScope>({
      query: ({ budgetId }) => contractRequest(duplicatesList, { budget_id: budgetId }),
      providesTags: (_r, _e, { budgetId }) => [{ type: 'Transactions', id: budgetId }],
    }),

    /** Keep the real bank row: it takes the reconciliation row's place and the created row is deleted. */
    keepDuplicateBankRow: b.mutation<
      DuplicateStepResult,
      BudgetScope & { reconciliationId: string; bankTransactionId: string }
    >({
      query: ({ budgetId, reconciliationId, bankTransactionId }) =>
        contractRequest(duplicatesKeepBankRow, {
          budget_id: budgetId,
          reconciliation_id: reconciliationId,
          bank_transaction_id: bankTransactionId,
        }),
      invalidatesTags: (_r, _e, { budgetId }) => duplicateWrite(budgetId),
    }),

    /** Not the same money: hide this pair until undone. */
    dismissDuplicate: b.mutation<
      DuplicateStepResult,
      BudgetScope & { reconciliationId: string; bankTransactionId: string }
    >({
      query: ({ budgetId, reconciliationId, bankTransactionId }) =>
        contractRequest(duplicatesDismiss, {
          budget_id: budgetId,
          reconciliation_id: reconciliationId,
          bank_transaction_id: bankTransactionId,
        }),
      invalidatesTags: (_r, _e, { budgetId }) => duplicateWrite(budgetId),
    }),

    /** Take back one keep or dismiss decision. */
    undoDuplicate: b.mutation<DuplicateUndoResult, BudgetScope & { stepId: string }>({
      query: ({ budgetId, stepId }) => contractRequest(duplicatesUndo, { budget_id: budgetId, step_id: stepId }),
      invalidatesTags: (_r, _e, { budgetId }) => duplicateWrite(budgetId),
    }),
  }),
});
