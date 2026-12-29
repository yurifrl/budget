/**
 * budgetApi slice: Payees: list, ledger, suggestion, rename/hide/merge, the
 * standing answer (budget-oe8f) and rename rules.
 * Injected into the one `budgetApi` (see ../api.ts); reducer path, tags and
 * cache behaviour are the slice's, unchanged by the split.
 */
import { contractRequest } from '@shared/contract-request';
import {
  payeesCreate,
  payeesDelete,
  payeesFieldRuleMatches,
  payeesList,
  payeesMerge,
  payeesMergeMany,
  payeesMergeUndo,
  payeesRename,
  payeesRenameRulesAdd,
  payeesRenameRulesApply,
  payeesRenameRulesApplyPreview,
  payeesRenameRulesList,
  payeesRenameRulesRemove,
  payeesRenameRulesRevert,
  payeesRenameRulesUpdate,
  payeesSetAnswer,
  payeesSetHidden,
  payeesSetRenameRule,
  payeesTransactions,
  payeesUnconvertedRules,
  payeeSuggestionGet,
} from '@shared/contracts/budget';
import type { OperationOutput } from '@shared/operation-contract';
import type { z } from '@shared/zod';
import type { MatchType, PayeeAnswer } from '@shared/domain/payees';
import type { PayeeAdminRow, PayeeRow } from '../rows';
import { type BudgetScope, scopedList } from './base';
import type { PayeeSuggestionRow, PayeeTxnRow } from './types';
import { planApi } from './plan';

type RenameRuleWire = OperationOutput<typeof payeesRenameRulesAdd>;
export type RenameRuleRow = Omit<RenameRuleWire, 'field_condition'>;

/**
 * The API lists a field rule as the `metadata` expression an app from before field rules can show, with its real
 * conditions beside it. Here it becomes the `field` rule it is.
 */
export const ruleFromWire = ({ field_condition: conditions, ...rule }: RenameRuleWire): RenameRuleRow =>
  conditions === undefined ? rule : { ...rule, match_type: 'field', condition: conditions };
export const payeesFromWire = (payees: PayeeAdminRow[]): PayeeAdminRow[] =>
  payees.map((payee) => (payee.rename_rules ? { ...payee, rename_rules: payee.rename_rules.map(ruleFromWire) } : payee));
/** The body of a rule add / update: a match type (text or `field`) and its condition, typed from the contract. */
export type RenameRuleBody = Pick<z.input<typeof payeesRenameRulesAdd.input>, 'match_type' | 'condition' | 'weight'>;
export type RenameRulePreview = OperationOutput<typeof payeesRenameRulesApplyPreview>;
export type RenameRuleApplyResult = OperationOutput<typeof payeesRenameRulesApply>;
export type RenameRuleRevertResult = OperationOutput<typeof payeesRenameRulesRevert>;
/** The stored rows a field rule holds for. */
export type FieldRuleMatches = OperationOutput<typeof payeesFieldRuleMatches>;
/** An old rule on the raw bank data that could not become a field rule. */
export type UnconvertedRule = OperationOutput<typeof payeesUnconvertedRules>[number];
/** What setting, changing or clearing a payee's answer did (budget-oe8f). */
export type PayeeAnswerResult = OperationOutput<typeof payeesSetAnswer>;
export type PayeeMergeResult = OperationOutput<typeof payeesMergeMany>;
export type PayeeMergeUndoResult = OperationOutput<typeof payeesMergeUndo>;

export const payeesApi = planApi.injectEndpoints({
  endpoints: (b) => ({
    /** Manage Payees: every payee, the accounts' transfer payees included (`transfer_account_id` set). */
    getPayeesWithTransfers: b.query<PayeeAdminRow[], BudgetScope>({
      query: ({ budgetId }) => contractRequest(payeesList, { budget_id: budgetId, include_transfers: 'true' }),
      transformResponse: payeesFromWire,
      providesTags: (_r, _e, { budgetId }) => [{ type: 'Payees', id: budgetId }],
    }),

    getPayees: b.query<PayeeAdminRow[], BudgetScope>({
      query: scopedList(payeesList),
      transformResponse: payeesFromWire,
      providesTags: (_r, _e, { budgetId }) => [{ type: 'Payees', id: budgetId }],
    }),

    /** A payee's transactions in the budget, newest first, paginated (syscd-app-kr7). */
    getPayeeTransactions: b.query<
      { rows: PayeeTxnRow[]; total: number },
      BudgetScope & { payeeId: string; limit?: number; offset?: number }
    >({
      query: ({ budgetId, payeeId, limit = 50, offset = 0 }) =>
        contractRequest(payeesTransactions, { id: payeeId, budget_id: budgetId, limit, offset }),
      providesTags: (_r, _e, { budgetId }) => [{ type: 'Payees', id: budgetId }],
    }),

    /** What the payee's next transaction would be categorized as (same
     * inference the server applies on transaction create, syscd-app-7pa). */
    getPayeeSuggestion: b.query<PayeeSuggestionRow, BudgetScope & { payeeId: string }>({
      query: ({ budgetId, payeeId }) => contractRequest(payeeSuggestionGet, { id: payeeId, budget_id: budgetId }),
      providesTags: (_r, _e, { budgetId }) => [{ type: 'Payees', id: budgetId }],
    }),

    addPayee: b.mutation<PayeeRow, BudgetScope & { name: string }>({
      query: ({ budgetId, name }) => contractRequest(payeesCreate, { budget_id: budgetId, name }),
      invalidatesTags: (_r, _e, { budgetId }) => [{ type: 'Payees', id: budgetId }],
    }),

    renamePayee: b.mutation<null, BudgetScope & { payeeId: string; name: string }>({
      query: ({ payeeId, name, budgetId }) => contractRequest(payeesRename, { id: payeeId, budget_id: budgetId, name }),
      // Transaction rows carry `payee_name`, so a rename must refresh the ledger too.
      invalidatesTags: (_r, _e, { budgetId }) => [
        { type: 'Payees', id: budgetId },
        { type: 'Transactions', id: budgetId },
      ],
    }),

    /** Tombstone a payee (YNAB delta semantics); historical transactions keep their payee_id. */
    deletePayee: b.mutation<null, BudgetScope & { payeeId: string }>({
      query: ({ payeeId, budgetId }) => contractRequest(payeesDelete, { id: payeeId, budget_id: budgetId }),
      invalidatesTags: (_r, _e, { budgetId }) => [{ type: 'Payees', id: budgetId }],
    }),

    /** Hide/unhide a payee — hidden payees vanish from pickers, reports keep them. */
    setPayeeHidden: b.mutation<null, BudgetScope & { payeeId: string; hidden: boolean }>({
      query: ({ payeeId, hidden, budgetId }) =>
        contractRequest(payeesSetHidden, { id: payeeId, budget_id: budgetId, hidden }),
      invalidatesTags: (_r, _e, { budgetId }) => [{ type: 'Payees', id: budgetId }],
    }),

    /**
     * The payee's standing answer (budget-oe8f): the one instruction about
     * every row of this payee — a category, a transfer (with the account a
     * missing other side would be created in), or none. The server applies it
     * to the rows waiting for an answer and reports what it did, so the
     * register, the balances and the Categorize queue all go stale.
     */
    setPayeeAnswer: b.mutation<PayeeAnswerResult, BudgetScope & { payeeId: string; answer: PayeeAnswer | null }>({
      query: ({ payeeId, answer, budgetId }) =>
        contractRequest(payeesSetAnswer, { id: payeeId, budget_id: budgetId, answer }),
      invalidatesTags: (_r, _e, { budgetId }) => [
        { type: 'Payees', id: budgetId },
        { type: 'Transactions', id: budgetId },
        { type: 'Accounts', id: budgetId },
        { type: 'Categorize', id: budgetId },
        { type: 'CategorizeRun', id: budgetId },
      ],
    }),

    /**
     * Merge a duplicate payee into a target: all its transactions are
     * re-pointed and the source is soft-deleted. Server reports the count.
     */
    mergePayees: b.mutation<{ merged_transactions: number; source_deleted: boolean }, BudgetScope & { payeeId: string; targetPayeeId: string }>({
      query: ({ payeeId, targetPayeeId, budgetId }) =>
        contractRequest(payeesMerge, { id: payeeId, budget_id: budgetId, target_id: targetPayeeId }),
      invalidatesTags: (_r, _e, { budgetId }) => [
        { type: 'Payees', id: budgetId },
        { type: 'Transactions', id: budgetId },
      ],
    }),

    /** Merge several payees into one kept payee, optionally renaming it; recorded so it can be undone. */
    mergePayeesMany: b.mutation<PayeeMergeResult, BudgetScope & { sourcePayeeIds: string[]; targetPayeeId: string; name?: string }>({
      query: ({ sourcePayeeIds, targetPayeeId, name, budgetId }) =>
        contractRequest(payeesMergeMany, {
          source_ids: sourcePayeeIds,
          target_id: targetPayeeId,
          ...(name !== undefined ? { name } : {}),
          budget_id: budgetId,
        }),
      invalidatesTags: (_r, _e, { budgetId }) => [
        { type: 'Payees', id: budgetId },
        { type: 'Transactions', id: budgetId },
      ],
    }),

    /** Undo a merge while what it changed still holds; anything changed since is left alone. */
    undoPayeeMerge: b.mutation<PayeeMergeUndoResult, BudgetScope & { mergeId: string }>({
      query: ({ mergeId, budgetId }) => contractRequest(payeesMergeUndo, { merge_id: mergeId, budget_id: budgetId }),
      invalidatesTags: (_r, _e, { budgetId }) => [
        { type: 'Payees', id: budgetId },
        { type: 'Transactions', id: budgetId },
      ],
    }),

    /** Set the payee's own renaming rule (condition + matcher; the payee's name is the target). */
    setPayeeRenameRule: b.mutation<null, BudgetScope & { payeeId: string; matchType: MatchType; condition: string }>({
      query: ({ payeeId, budgetId, matchType, condition }) =>
        contractRequest(payeesSetRenameRule, { id: payeeId, budget_id: budgetId, match_type: matchType, condition }),
      invalidatesTags: (_r, _e, { budgetId }) => [{ type: 'Payees', id: budgetId }],
    }),

    /** A payee's renaming rules, read fresh from the server (never a cached answer): what a multi-step change checks before it writes. */
    getPayeeRenameRules: b.query<RenameRuleRow[], BudgetScope & { payeeId: string }>({
      query: ({ payeeId, budgetId }) => contractRequest(payeesRenameRulesList, { id: payeeId, budget_id: budgetId }),
      transformResponse: (wire: RenameRuleWire[]) => wire.map(ruleFromWire),
      keepUnusedDataFor: 0,
    }),

    /** Add a renaming rule to a payee (a transfer payee too): applies to rows imported from now on. */
    addPayeeRenameRule: b.mutation<RenameRuleRow, BudgetScope & { payeeId: string; rule: RenameRuleBody }>({
      query: ({ payeeId, budgetId, rule }) => contractRequest(payeesRenameRulesAdd, { id: payeeId, budget_id: budgetId, ...rule }),
      transformResponse: ruleFromWire,
      invalidatesTags: (_r, _e, { budgetId }) => [{ type: 'Payees', id: budgetId }],
    }),

    updatePayeeRenameRule: b.mutation<RenameRuleRow, BudgetScope & { payeeId: string; ruleId: string; rule: RenameRuleBody }>({
      query: ({ payeeId, ruleId, budgetId, rule }) =>
        contractRequest(payeesRenameRulesUpdate, { id: payeeId, rule_id: ruleId, budget_id: budgetId, ...rule }),
      transformResponse: ruleFromWire,
      invalidatesTags: (_r, _e, { budgetId }) => [{ type: 'Payees', id: budgetId }],
    }),

    removePayeeRenameRule: b.mutation<null, BudgetScope & { payeeId: string; ruleId: string }>({
      query: ({ payeeId, ruleId, budgetId }) =>
        contractRequest(payeesRenameRulesRemove, { id: payeeId, rule_id: ruleId, budget_id: budgetId }),
      invalidatesTags: (_r, _e, { budgetId }) => [{ type: 'Payees', id: budgetId }],
    }),

    /** Try a field rule before saving it. A POST (it carries a document number), but it writes nothing. */
    fieldRuleMatches: b.mutation<FieldRuleMatches, BudgetScope & { condition: string; payeeId?: string; ruleId?: string; weight?: number }>({
      query: ({ budgetId, condition, payeeId, ruleId, weight }) =>
        contractRequest(payeesFieldRuleMatches, { budget_id: budgetId, condition, payee_id: payeeId, rule_id: ruleId, weight }),
    }),

    /** The old rules the person has to write again. */
    getUnconvertedRules: b.query<UnconvertedRule[], BudgetScope>({
      query: scopedList(payeesUnconvertedRules),
      providesTags: (_r, _e, { budgetId }) => [{ type: 'Payees', id: budgetId }],
    }),

    /** Dry run of "Apply to past transactions": always asks the server (never a cached answer). */
    previewRenameRuleApply: b.query<RenameRulePreview, BudgetScope & { payeeId: string; ruleId: string }>({
      query: ({ payeeId, ruleId, budgetId }) =>
        contractRequest(payeesRenameRulesApplyPreview, { id: payeeId, rule_id: ruleId, budget_id: budgetId }),
      keepUnusedDataFor: 0,
    }),

    applyRenameRule: b.mutation<RenameRuleApplyResult, BudgetScope & { payeeId: string; ruleId: string }>({
      query: ({ payeeId, ruleId, budgetId }) =>
        contractRequest(payeesRenameRulesApply, { id: payeeId, rule_id: ruleId, budget_id: budgetId }),
      // Rows' payees and transfer hints changed: the list, the register and the balances refetch.
      invalidatesTags: (_r, _e, { budgetId }) => [
        { type: 'Payees', id: budgetId },
        { type: 'Transactions', id: budgetId },
        { type: 'Accounts', id: budgetId },
      ],
    }),

    /** Undo of an apply, by its apply_id. */
    revertRenameRuleApply: b.mutation<RenameRuleRevertResult, BudgetScope & { applyId: string }>({
      query: ({ applyId, budgetId }) => contractRequest(payeesRenameRulesRevert, { budget_id: budgetId, apply_id: applyId }),
      // Rows' payees and transfer hints changed: the list, the register and the balances refetch.
      invalidatesTags: (_r, _e, { budgetId }) => [
        { type: 'Payees', id: budgetId },
        { type: 'Transactions', id: budgetId },
        { type: 'Accounts', id: budgetId },
      ],
    }),
  }),
});
