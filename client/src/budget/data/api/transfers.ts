/**
 * budgetApi slice: transfers between own accounts (budget-mit6): the review
 * list of suggestions, link / unlink (Undo), assigning rows (a source) to an
 * account with its undo and the list of past assignments (budget-dldp) and
 * "not a transfer" decisions. Injected into the one `budgetApi` (see
 * ../api.ts). Every write refreshes the register (rows carry the suggestion
 * summary) and the payees list.
 */
import { contractRequest } from '@shared/contract-request';
import {
  transferSuggestionsList,
  transfersAnswerRows,
  transfersAssign,
  transfersAssignmentsList,
  transfersAssignmentUndo,
  transfersCreatePeers,
  transfersIdentityApprove,
  transfersLink,
  transfersMark,
  transfersPayeesList,
  transfersUnlink,
} from '@shared/contracts/budget';
import type { OperationOutput } from '@shared/operation-contract';
import type { z } from '@shared/zod';
import { type BudgetScope } from './base';
import { connectionsApi } from './connections';

export type TransferSuggestion = OperationOutput<typeof transferSuggestionsList>[number];
export type TransferLinkResult = OperationOutput<typeof transfersLink>;
export type TransferLinkInput = z.input<typeof transfersLink.input>['links'][number];
export type TransferAssignInput = Omit<z.input<typeof transfersAssign.input>, 'budget_id'>;
export type TransferAssignResult = OperationOutput<typeof transfersAssign>;
export type TransferAssignment = OperationOutput<typeof transfersAssignmentsList>[number];
export type TransferAssignmentUndoResult = OperationOutput<typeof transfersAssignmentUndo>;
export type TransferPayeeGroup = OperationOutput<typeof transfersPayeesList>[number];
export type TransferPayeeRow = TransferPayeeGroup['rows'][number];
export type TransferIdentityApproveInput = Omit<z.input<typeof transfersIdentityApprove.input>, 'budget_id'>;
export type TransferIdentityApproveResult = OperationOutput<typeof transfersIdentityApprove>;
export type TransferAnswerRowsResult = OperationOutput<typeof transfersAnswerRows>;
export type TransferCreatePeersResult = OperationOutput<typeof transfersCreatePeers>;

/** The tags a transfer write refreshes: the register, the accounts, the payees (rules), Categorize and its run card. */
const TRANSFER_WRITE_TAGS = ['Transactions', 'Accounts', 'Payees', 'Categorize', 'CategorizeRun'] as const; // eslint-disable-line budget-i18n/no-untranslated-string -- cache tag names, not UI text
const transferWrite = (budgetId: string) => TRANSFER_WRITE_TAGS.map((type) => ({ type, id: budgetId }));

export const transfersApi = connectionsApi.injectEndpoints({
  endpoints: (b) => ({
    getTransferSuggestions: b.query<TransferSuggestion[], BudgetScope & { accountId?: string | null }>({
      query: ({ budgetId, accountId }) =>
        contractRequest(transferSuggestionsList, { budget_id: budgetId, ...(accountId ? { account_id: accountId } : {}) }),
      providesTags: (_r, _e, { budgetId }) => [{ type: 'Transactions', id: budgetId }],
    }),

    linkTransfers: b.mutation<TransferLinkResult, BudgetScope & { links: TransferLinkInput[] }>({
      // Never remember_payee: that writes the old per-payee transfer rule. "Always treat X as a transfer" is a renaming rule.
      query: ({ budgetId, links }) => contractRequest(transfersLink, { budget_id: budgetId, links, remember_payee: false }),
      invalidatesTags: (_r, _e, { budgetId }) => transferWrite(budgetId),
    }),

    /** Rows (a source, or one row) assigned to an account as transfers, with the rule to remember: one step, one undo. */
    assignTransfers: b.mutation<TransferAssignResult, BudgetScope & TransferAssignInput>({
      query: ({ budgetId, ...input }) => contractRequest(transfersAssign, { budget_id: budgetId, ...input }),
      invalidatesTags: (_r, _e, { budgetId }) => transferWrite(budgetId),
    }),

    /** Approve suggestions matched by identity: one step, one undo. A refusal (409: the list changed) re-reads the list too. */
    approveIdentityTransfers: b.mutation<TransferIdentityApproveResult, BudgetScope & TransferIdentityApproveInput>({
      query: ({ budgetId, ...input }) => contractRequest(transfersIdentityApprove, { budget_id: budgetId, ...input }),
      invalidatesTags: (_r, _e, { budgetId }) => transferWrite(budgetId),
    }),

    /** Past assignments not undone yet (the Transfers tab's "Assigned"); re-read with the register. */
    getTransferAssignments: b.query<TransferAssignment[], BudgetScope>({
      query: ({ budgetId }) => contractRequest(transfersAssignmentsList, { budget_id: budgetId }),
      providesTags: (_r, _e, { budgetId }) => [{ type: 'Transactions', id: budgetId }],
    }),

    undoTransferAssignment: b.mutation<TransferAssignmentUndoResult, BudgetScope & { assignmentId: string }>({
      query: ({ budgetId, assignmentId }) => contractRequest(transfersAssignmentUndo, { budget_id: budgetId, assignment_id: assignmentId }),
      invalidatesTags: (_r, _e, { budgetId }) => transferWrite(budgetId),
    }),

    /** The Transfers tab's payee cards: waiting rows that look like transfers, one card per payee. */
    getTransferPayees: b.query<TransferPayeeGroup[], BudgetScope>({
      query: ({ budgetId }) => contractRequest(transfersPayeesList, { budget_id: budgetId }),
      providesTags: (_r, _e, { budgetId }) => [{ type: 'Transactions', id: budgetId }],
    }),

    /** "Transfer" on one card: links exactly these rows, and leaves the payees' standing answers alone (one undoable step). */
    answerTransferRows: b.mutation<TransferAnswerRowsResult, BudgetScope & { transactionIds: string[] }>({
      query: ({ budgetId, transactionIds }) => contractRequest(transfersAnswerRows, { budget_id: budgetId, transaction_ids: transactionIds }),
      invalidatesTags: (_r, _e, { budgetId }) => transferWrite(budgetId),
    }),

    /** Create the other side, in one account, for unmatched rows of one payee (one undoable step). */
    createTransferPeers: b.mutation<
      TransferCreatePeersResult,
      BudgetScope & { payeeId: string; accountId: string; transactionIds: string[] }
    >({
      query: ({ budgetId, payeeId, accountId, transactionIds }) =>
        contractRequest(transfersCreatePeers, {
          budget_id: budgetId,
          payee_id: payeeId,
          account_id: accountId,
          transaction_ids: transactionIds,
        }),
      invalidatesTags: (_r, _e, { budgetId }) => transferWrite(budgetId),
    }),

    unlinkTransfers: b.mutation<{ unlinked: number }, BudgetScope & { transactionIds: string[] }>({
      query: ({ budgetId, transactionIds }) => contractRequest(transfersUnlink, { budget_id: budgetId, transaction_ids: transactionIds }),
      invalidatesTags: (_r, _e, { budgetId }) => transferWrite(budgetId),
    }),

    markTransfers: b.mutation<{ updated: number }, BudgetScope & { transactionIds: string[]; state: 'dismissed' | null }>({
      query: ({ budgetId, transactionIds, state }) =>
        contractRequest(transfersMark, { budget_id: budgetId, transaction_ids: transactionIds, state }),
      invalidatesTags: (_r, _e, { budgetId }) => transferWrite(budgetId),
    }),
  }),
});
