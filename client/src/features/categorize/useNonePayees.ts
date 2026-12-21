/**
 * Wiring of the None tab's payee cards (budget-2ddn): setting a payee's
 * standing category answer and the Undo toast. The mutation invalidates the
 * Categorize tags, so the queue refetches on success and after an undo.
 */

import { useEffect, useState } from 'react';

import {
  useSetPayeeAnswerMutation,
  useUndoTransferAssignmentMutation,
} from '@/budget/data/api';
import type { TransferToastState } from '@/features/transfers';
import { apiErrorMessage } from '@/platform/api/baseQuery';

import { t } from './i18n';
import type { PickedCategory } from './page.logic';

export interface NonePayeesState {
  toast: TransferToastState | null;
  /** Set the payee's standing category answer; fills its waiting rows. */
  setCategory: (payeeId: string, payeeName: string, category: PickedCategory) => Promise<boolean>;
}

export function useNonePayees({ budgetId }: { budgetId: string | null }): NonePayeesState {
  const scope = { budgetId: budgetId ?? '' };
  const [setAnswer] = useSetPayeeAnswerMutation();
  const [undoAssignment] = useUndoTransferAssignmentMutation();
  const [toast, setToast] = useState<TransferToastState | null>(null);

  useEffect(() => {
    if (!toast) return;
    const id = setTimeout(() => setToast(null), toast.undo ? 10_000 : 3500);
    return () => clearTimeout(id);
  }, [toast]);

  /** Set the payee's standing category answer; fills its waiting rows. */
  const setCategory = async (
    payeeId: string,
    payeeName: string,
    category: PickedCategory,
  ): Promise<boolean> => {
    if (!budgetId) return false;
    try {
      const res = await setAnswer({
        ...scope,
        payeeId,
        answer: { kind: 'category', category_id: category.id },
      }).unwrap();
      const assignmentId = res.assignment_id;
      const undo = assignmentId
        ? () => {
            void (async () => {
              try {
                await undoAssignment({ ...scope, assignmentId }).unwrap();
                setToast({ text: t('transferPayee.undone') });
              } catch (err) {
                setToast({ text: apiErrorMessage(err, t('none.actionFailed')) });
              }
            })();
          }
        : undefined;
      setToast({
        text: t('none.filled', { count: res.filled, payee: payeeName, category: category.label }),
        ...(undo ? { undo } : {}),
      });
      return true;
    } catch (err) {
      setToast({ text: apiErrorMessage(err, t('none.actionFailed')) });
      return false;
    }
  };

  return { toast, setCategory };
}
