/**
 * The possible duplicates of a budget and the person's answers (budget-ylp1). An answer rides the page's toast with Undo, the only
 * place to take it back, and ends when the list was read again, so a button cannot answer the same rows twice.
 */
import { useRef, useState } from 'react';

import {
  useDismissDuplicateMutation,
  useGetDuplicatesQuery,
  useGetDoubleTransfersQuery,
  useKeepBankTransferMutation,
  useKeepDuplicateBankRowMutation,
  useUndoDuplicateMutation,
} from '@/budget/data/api';
import type { TransferToastState } from '@/features/transfers';
import { apiErrorMessage } from '@/platform/api/baseQuery';

import { answeredText, undoneText, type DuplicateTarget } from './duplicates.logic';
import { t } from './i18n';

/** How many cards the tab has; undefined until both lists were read. */
export function useDuplicateCount(budgetId: string | null): number | undefined {
  const scope = { budgetId: budgetId ?? '' };
  const { currentData: pairs } = useGetDuplicatesQuery(scope, { skip: !budgetId });
  const { currentData: transfers } = useGetDoubleTransfersQuery(scope, { skip: !budgetId });
  return pairs && transfers && pairs.length + transfers.length;
}

export function useDuplicates({ budgetId, showToast }: { budgetId: string | null; showToast: (toast: TransferToastState) => void }) {
  const scope = { budgetId: budgetId ?? '' };
  const pairs = useGetDuplicatesQuery(scope, { skip: !budgetId });
  const transfers = useGetDoubleTransfersQuery(scope, { skip: !budgetId });
  const [keepRow] = useKeepDuplicateBankRowMutation();
  const [keepTransfer] = useKeepBankTransferMutation();
  const [dismiss] = useDismissDuplicateMutation();
  const [undoStep] = useUndoDuplicateMutation();
  const running = useRef(false);
  const [busy, setBusy] = useState(false);

  const reread = async (): Promise<void> => {
    try {
      await Promise.all([pairs.refetch(), transfers.refetch()]);
    } catch {
      // The page was left meanwhile: nothing to read again.
    }
  };

  const undo = async (stepId: string): Promise<void> => {
    try {
      showToast(undoneText(await undoStep({ ...scope, stepId }).unwrap()));
    } catch (err) {
      showToast({ text: apiErrorMessage(err, t('error.undo')), failed: true });
    }
  };

  const send = (answer: 'keep' | 'dismiss', { kind, ownId, bankId }: DuplicateTarget) => {
    if (answer === 'dismiss') return dismiss({ ...scope, reconciliationId: ownId, bankTransactionId: bankId }).unwrap();
    return kind === 'transfer'
      ? keepTransfer({ ...scope, byHandOutId: ownId, bankOutId: bankId }).unwrap()
      : keepRow({ ...scope, reconciliationId: ownId, bankTransactionId: bankId }).unwrap();
  };

  const answer = async (choice: 'keep' | 'dismiss', target: DuplicateTarget): Promise<void> => {
    if (!budgetId || running.current) return;
    running.current = true;
    setBusy(true);
    try {
      const { step_id: stepId } = await send(choice, target);
      showToast({ text: answeredText(choice, target), undo: () => void undo(stepId) });
    } catch (err) {
      // Its own message when the rows changed since (`duplicate_pair_changed`).
      showToast({ text: apiErrorMessage(err, t('error.answer')), failed: true });
    }
    await reread();
    running.current = false;
    setBusy(false);
  };

  return {
    pairs: pairs.currentData,
    transfers: transfers.currentData,
    failed: pairs.isError || transfers.isError,
    busy,
    retry: () => void reread(),
    keep: (target: DuplicateTarget) => void answer('keep', target),
    dismiss: (target: DuplicateTarget) => void answer('dismiss', target),
  };
}

export type DuplicatesState = ReturnType<typeof useDuplicates>;
