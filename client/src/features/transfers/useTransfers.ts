/**
 * useTransfers: the transfer suggestions of the active budget (one query for
 * the chip count, the review list, the register popover and the Categorize
 * Transfers tab), the popover target, and the actions with their toast:
 *
 * - `assign`: rows (a source, or the popover's one row) become transfers with
 *   an account, and "Always treat … as a transfer" is remembered as a renaming
 *   rule on that account's transfer payee, in ONE server step
 *   (budget_transfers_assign). Its Undo takes the whole step back.
 * - `linkMany`: matcher pairs accepted as they are (no rule).
 * - `approveIdentity`: pairs the bank data names, one or many, in ONE server step
 *   (budget_transfers_identity_approve); its Undo takes the whole step back. It ends when the list was read again, so a button
 *   cannot send the same pairs twice.
 * - `dismiss`: "not a transfer", undone by clearing the mark.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';

import {
  useApproveIdentityTransfersMutation,
  useAssignTransfersMutation,
  useGetTransferSuggestionsQuery,
  useLinkTransfersMutation,
  useMarkTransfersMutation,
  useUndoTransferAssignmentMutation,
  useUnlinkTransfersMutation,
  type TransferAssignInput,
  type TransferIdentityApproveInput,
  type TransferLinkInput,
  type TransferSuggestion,
} from '@/budget/data/api';
import { apiErrorCode, apiErrorMessage } from '@/platform/api/baseQuery';
import { t } from './i18n';
import { ruleToCreate, type RuleDraft } from './transferRule.logic';
import { assignedToast, findSuggestion, linkedToast, scopeSuggestions, undoneToast } from './transfers.logic';

const EMPTY: TransferSuggestion[] = [];

export interface TransferToastState {
  text: string;
  undo?: () => void;
  /** Nothing was saved: no check mark, and it stays as long as one with Undo. */
  failed?: boolean;
}

/** One assignment as the UI asks for it: the rows, the account, the rule to remember (null: none). */
export interface AssignRequest {
  rows: TransferAssignInput['rows'];
  accountId: string;
  /** The account's name, for the toast. */
  accountName: string;
  rule: RuleDraft | null;
}

export function useTransfers({ budgetId, accountId }: { budgetId: string | null | undefined; accountId: string | null }) {
  const scope = { budgetId: budgetId ?? '' };
  const query = useGetTransferSuggestionsQuery(scope, { skip: !budgetId });
  const all = query.data ?? EMPTY;
  const scoped = useMemo(() => scopeSuggestions(all, accountId), [all, accountId]);
  const [link] = useLinkTransfersMutation();
  const [unlink] = useUnlinkTransfersMutation();
  const [approveMutation] = useApproveIdentityTransfersMutation();
  const [mark] = useMarkTransfersMutation();
  const [assignMutation] = useAssignTransfersMutation();
  const [undoAssignMutation] = useUndoTransferAssignmentMutation();

  const [toast, setToast] = useState<TransferToastState | null>(null);
  useEffect(() => {
    if (!toast) return;
    // An undo has to outlive the time it takes to read the line and reach it:
    // the same 10 s the Categorize accept toast gives.
    const id = setTimeout(() => setToast(null), toast.undo || toast.failed ? 10_000 : 3500);
    return () => clearTimeout(id);
  }, [toast]);

  const [popover, setPopover] = useState<{ txnId: string; x: number; y: number } | null>(null);
  const popoverItem = popover ? findSuggestion(all, popover.txnId) : undefined;

  const undoLinks = useCallback(
    async (ids: string[]) => {
      try {
        await unlink({ ...scope, transactionIds: ids }).unwrap();
        setToast({ text: t('toast.undone') });
      } catch (err) {
        setToast({ text: apiErrorMessage(err, t('error.unlink')), failed: true });
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [budgetId, unlink],
  );

  /** Take back one assignment, whole (the toast's Undo, and the Transfers tab's "Assigned" list). */
  const undoAssignment = async (assignmentId: string): Promise<boolean> => {
    if (!budgetId) return false;
    try {
      const result = await undoAssignMutation({ ...scope, assignmentId }).unwrap();
      setToast({ text: undoneToast(result) });
      return true;
    } catch (err) {
      setToast({ text: apiErrorMessage(err, t('error.unlink')), failed: true });
      return false;
    }
  };

  /** Assign rows to an account as transfers (and remember the rule): one step; resolves true when it went through. */
  const assign = async (request: AssignRequest): Promise<boolean> => {
    if (!budgetId || request.rows.length === 0) return false;
    const rule = request.rule ? ruleToCreate(true, request.rule) : null;
    if (request.rule && !rule) {
      setToast({ text: t('rule.invalid') });
      return false;
    }
    try {
      const result = await assignMutation({ ...scope, account_id: request.accountId, rows: request.rows, rule }).unwrap();
      setToast({ text: assignedToast(result, request.accountName), undo: () => void undoAssignment(result.assignment_id) });
      return true;
    } catch (err) {
      setToast({ text: apiErrorMessage(err, t('error.link')), failed: true });
      return false;
    }
  };

  /** Link matcher pairs as they are; resolves true when the link went through. */
  const linkMany = async (links: TransferLinkInput[]): Promise<boolean> => {
    if (!budgetId || links.length === 0) return false;
    try {
      const result = await link({ ...scope, links }).unwrap();
      setToast({ text: linkedToast(result), undo: () => void undoLinks(result.linked) });
      return true;
    } catch (err) {
      setToast({ text: apiErrorMessage(err, t('error.link')), failed: true });
      return false;
    }
  };

  /** Approve pairs of one kind: all or nothing; resolves true when it went through. */
  const approveIdentity = async (input: TransferIdentityApproveInput): Promise<boolean> => {
    if (!budgetId || input.pairs.length === 0) return false;
    try {
      const result = await approveMutation({ ...scope, ...input }).unwrap();
      setToast({ text: t('toast.approved', { count: result.approved }), undo: () => void undoAssignment(result.assignment_id) });
      await query.refetch();
      return true;
    } catch (err) {
      const changed = apiErrorCode(err) === 'transfer_suggestions_changed';
      setToast({ text: changed ? t('toast.listChanged') : apiErrorMessage(err, t('error.link')), failed: true });
      await query.refetch();
      return false;
    }
  };

  const dismiss = async (ids: string[]): Promise<boolean> => {
    if (!budgetId || ids.length === 0) return false;
    try {
      await mark({ ...scope, transactionIds: ids, state: 'dismissed' }).unwrap();
      const undo = () =>
        void mark({ ...scope, transactionIds: ids, state: null })
          .unwrap()
          .then(() => setToast({ text: t('toast.undone') }))
          .catch((err: unknown) => setToast({ text: apiErrorMessage(err, t('error.dismiss')), failed: true }));
      setToast({ text: t('toast.dismissed', { count: ids.length }), undo });
      return true;
    } catch (err) {
      setToast({ text: apiErrorMessage(err, t('error.dismiss')), failed: true });
      return false;
    }
  };

  return {
    all,
    scoped,
    loading: query.isLoading,
    failed: query.isError,
    retry: () => void query.refetch(),
    popover,
    popoverItem,
    openPopover: (txnId: string, x: number, y: number) => {
      setToast((shown) => (shown?.failed ? null : shown)); // the popover shows errors of its own
      setPopover({ txnId, x, y });
    },
    closePopover: () => setPopover(null),
    assign,
    undoAssignment,
    linkMany,
    approveIdentity,
    dismiss,
    toast,
    showToast: setToast,
    closeToast: () => setToast(null),
  };
}

export type TransfersState = ReturnType<typeof useTransfers>;
