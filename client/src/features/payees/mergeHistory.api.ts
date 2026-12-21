/**
 * The merge-history query was not part of the payees data slice yet. It is
 * injected here, into the same `budgetApi`, so it shares the store cache and
 * the `Payees` tag: merging or undoing invalidates the history too.
 */

import { contractRequest } from '@shared/contract-request';
import { payeesMergeHistory } from '@shared/contracts/budget';
import type { OperationOutput } from '@shared/operation-contract';

import { budgetApi, type BudgetScope } from '@/budget/data/api';

export type PayeeMergeHistory = OperationOutput<typeof payeesMergeHistory>;
export type PayeeMergeHistoryRow = PayeeMergeHistory['merges'][number];

export const mergeHistoryApi = budgetApi.injectEndpoints({
  endpoints: (b) => ({
    getPayeeMergeHistory: b.query<PayeeMergeHistory, BudgetScope>({
      query: ({ budgetId }) => contractRequest(payeesMergeHistory, { budget_id: budgetId }),
      providesTags: (_r, _e, { budgetId }) => [{ type: 'Payees', id: budgetId }],
    }),
  }),
  overrideExisting: true,
});

export const { useGetPayeeMergeHistoryQuery } = mergeHistoryApi;
