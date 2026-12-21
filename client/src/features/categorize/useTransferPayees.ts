/**
 * Wiring of the Transfers tab grouped by payee (budget-8l4p): the payee cards
 * read from the server, the "Assigned" list of steps that can still be taken
 * back, and the three answers on a card — Transfer (sets the payee's standing
 * transfer answer and links every row with a real match), Not a transfer
 * (clears the answer and marks the waiting rows dismissed so they are ordinary
 * rows needing a category), and create the other side for the unmatched rows
 * in the chosen account (default off, one undoable step). Each answer rides a
 * toast with Undo.
 */

import { useEffect, useMemo, useState } from 'react';

import {
  useCreateTransferPeersMutation,
  useGetTransferAssignmentsQuery,
  useGetTransferPayeesQuery,
  useMarkTransfersMutation,
  useSetPayeeAnswerMutation,
  useUndoTransferAssignmentMutation,
  type TransferAssignment,
  type TransferPayeeGroup,
} from '@/budget/data/api';
import type { PayeeAnswer } from '@shared/domain/payees';
import type { TransferToastState } from '@/features/transfers';
import { apiErrorMessage } from '@/platform/api/baseQuery';

import { t } from './i18n';
import { unmatchedRowIds } from './transferPayees.logic';

const NO_GROUPS: readonly TransferPayeeGroup[] = [];
const NO_ASSIGNMENTS: readonly TransferAssignment[] = [];

export function useTransferPayees({ budgetId }: { budgetId: string | null }) {
  const scope = { budgetId: budgetId ?? '' };
  const query = useGetTransferPayeesQuery(scope, { skip: !budgetId });
  const assignmentsQuery = useGetTransferAssignmentsQuery(scope, { skip: !budgetId });
  const [setAnswer] = useSetPayeeAnswerMutation();
  const [createPeers] = useCreateTransferPeersMutation();
  const [mark] = useMarkTransfersMutation();
  const [undoAssignmentMutation] = useUndoTransferAssignmentMutation();

  const groups = query.data ?? NO_GROUPS;
  const assignments = assignmentsQuery.data ?? NO_ASSIGNMENTS;

  const [toast, setToast] = useState<TransferToastState | null>(null);
  useEffect(() => {
    if (!toast) return;
    const id = setTimeout(() => setToast(null), toast.undo ? 10_000 : 3500);
    return () => clearTimeout(id);
  }, [toast]);

  const header = useMemo(() => {
    const payees = groups.length;
    const transactions = groups.reduce((sum, g) => sum + g.rows.length, 0);
    return { payees, transactions };
  }, [groups]);

  const undoStep = async (assignmentId: string): Promise<void> => {
    if (!budgetId) return;
    try {
      await undoAssignmentMutation({ ...scope, assignmentId }).unwrap();
      setToast({ text: t('transferPayee.undone') });
    } catch (err) {
      setToast({ text: apiErrorMessage(err, t('transferPayee.actionFailed')) });
    }
  };

  /** "Transfer": the payee's rows are transfers; every row with a real match is linked now. */
  const transfer = async (group: TransferPayeeGroup, accountId: string | null): Promise<boolean> => {
    if (!budgetId) return false;
    try {
      const answer: PayeeAnswer = { kind: 'transfer', account_id: accountId };
      const res = await setAnswer({ ...scope, payeeId: group.payee_id, answer }).unwrap();
      setToast({
        text: t('transferPayee.answerToast', { linked: res.filled, unmatched: res.unmatched }),
        ...(res.assignment_id ? { undo: () => void undoStep(res.assignment_id!) } : {}),
      });
      return true;
    } catch (err) {
      setToast({ text: apiErrorMessage(err, t('transferPayee.actionFailed')) });
      return false;
    }
  };

  /** "Not a transfer": an ordinary payee needing a category; its waiting rows stop being asked as transfers. */
  const notTransfer = async (group: TransferPayeeGroup): Promise<boolean> => {
    if (!budgetId || group.rows.length === 0) return false;
    const ids = group.rows.map((r) => r.transaction_id);
    const previous = group.answer?.kind === 'transfer' ? group.answer : null;
    try {
      if (previous) await setAnswer({ ...scope, payeeId: group.payee_id, answer: null }).unwrap();
      await mark({ ...scope, transactionIds: ids, state: 'dismissed' }).unwrap();
      const undo = () => {
        void mark({ ...scope, transactionIds: ids, state: null })
          .unwrap()
          .then(async () => {
            if (previous) await setAnswer({ ...scope, payeeId: group.payee_id, answer: previous }).unwrap();
            setToast({ text: t('transferPayee.undone') });
          })
          .catch((err: unknown) => setToast({ text: apiErrorMessage(err, t('transferPayee.actionFailed')) }));
      };
      setToast({ text: t('transferPayee.notTransferToast', { count: ids.length }), undo });
      return true;
    } catch (err) {
      setToast({ text: apiErrorMessage(err, t('transferPayee.actionFailed')) });
      return false;
    }
  };

  /** "Create the other side": only for unmatched rows of this payee, in the chosen account (default off). */
  const createGroupPeers = async (group: TransferPayeeGroup, accountId: string, accountName: string): Promise<boolean> => {
    if (!budgetId) return false;
    const ids = unmatchedRowIds(group);
    if (ids.length === 0) return false;
    try {
      const res = await createPeers({ ...scope, payeeId: group.payee_id, accountId, transactionIds: ids }).unwrap();
      setToast({
        text: t('transferPayee.peersToast', { count: res.created, account: accountName }),
        undo: () => void undoStep(res.assignment_id),
      });
      return true;
    } catch (err) {
      setToast({ text: apiErrorMessage(err, t('transferPayee.actionFailed')) });
      return false;
    }
  };

  return {
    groups,
    assignments,
    header,
    loading: query.isLoading || assignmentsQuery.isLoading,
    failed: query.isError,
    retry: () => {
      void query.refetch();
      void assignmentsQuery.refetch();
    },
    transfer,
    notTransfer,
    createPeers: createGroupPeers,
    undoAssignment: (id: string) => void undoStep(id),
    toast,
    closeToast: () => setToast(null),
  };
}

export type TransferPayeesState = ReturnType<typeof useTransferPayees>;
