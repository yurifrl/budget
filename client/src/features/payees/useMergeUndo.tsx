/**
 * The bottom toast after a merge: what was merged, with Undo (by merge_id)
 * while the undo is still on offer, and what the undo put back. The screen
 * owns it, so it outlasts picking another payee.
 */

import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { View, useWindowDimensions } from 'react-native';

import { useUndoPayeeMergeMutation, type PayeeMergeResult } from '@/budget/data/api';
import { displaySystemName } from '@/domain/systemNames';
import { apiErrorMessage } from '@/platform/api/baseQuery';
import { ActionToast } from '@/ui/primitives/ActionToast';
import { t } from './i18n';
import { mergeUndoneMessage } from './merge.logic';
import { styles } from './styles';

interface ToastState {
  message: string;
  /** Set while the Undo of this merge is on offer. */
  mergeId: string | null;
  error?: boolean;
}

const UNDO_MS = 10_000;
const NOTE_MS = 5_000;

export function useMergeUndo(budgetId: string): {
  showMerged: (result: PayeeMergeResult) => void;
  /** Undo a merge from the history list; reports through the same toast. */
  undoFromHistory: (mergeId: string) => Promise<void>;
  undoing: boolean;
  node: ReactNode;
} {
  const [toast, setToast] = useState<ToastState | null>(null);
  const [undoPayeeMerge, undoState] = useUndoPayeeMergeMutation();
  // Phone: lift the toast above the shell's floating "+ Transaction" button, which would cover Undo.
  const narrow = useWindowDimensions().width < 700;

  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(null), toast.mergeId ? UNDO_MS : NOTE_MS);
    return () => clearTimeout(timer);
  }, [toast]);

  const showMerged = useCallback((result: PayeeMergeResult) => {
    setToast({
      message: t('merge.toast', {
        count: result.sources.length + 1,
        name: displaySystemName(result.target_name),
      }),
      mergeId: result.merge_id,
    });
  }, []);

  const runUndo = useCallback(
    async (mergeId: string) => {
      // Drop the action while the request runs so a second press cannot fire it twice.
      setToast((prev) => (prev ? { ...prev, mergeId: null } : null));
      try {
        const result = await undoPayeeMerge({ budgetId, mergeId }).unwrap();
        setToast({ message: mergeUndoneMessage(result), mergeId: null });
      } catch (err) {
        setToast({ message: apiErrorMessage(err, t('error.undoMerge')), mergeId: null, error: true });
      }
    },
    [budgetId, undoPayeeMerge],
  );

  const pendingMergeId = toast?.mergeId ?? null;
  const node = toast ? (
    <View pointerEvents="box-none" style={[styles.toastHost, narrow && styles.toastHostPhone]}>
      <ActionToast
        message={toast.message}
        leading={toast.error ? null : '✓'}
        actionLabel={pendingMergeId ? t('apply.undo') : undefined}
        onAction={pendingMergeId ? () => void runUndo(pendingMergeId) : undefined}
      />
    </View>
  ) : null;

  return { showMerged, undoFromHistory: runUndo, undoing: undoState.isLoading, node };
}
