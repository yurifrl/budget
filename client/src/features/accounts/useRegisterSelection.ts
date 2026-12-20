/**
 * useRegisterSelection: multi-select for the register's selection action bar
 * (Images #7/#8/#9). Owns the checked ids and the shift-click anchor, derives
 * the bar's flags through domain/registerSelection, and wires every bulk
 * action (categorize/flag/clear/memo, match, duplicate, move, export, delete)
 * and the web keyboard shortcuts to its mutation.
 */

import { useCallback, useEffect, useMemo } from 'react';
import { Alert, type GestureResponderEvent } from 'react-native';

import {
  hideTransactions,
  useAddTransactionMutation,
  useDeleteTransactionMutation,
  useUpdateTransactionMutation,
} from '@/budget/data/api';
import type { TransactionInput } from '@/budget/data/mapping';
import { todayIso } from '@/domain/format';
import {
  duplicateDraft,
  selectionAllCleared,
  selectionCanMatch,
  selectionMoveTargets,
  selectionShortcut,
  unmatchTargets,
} from '@/domain/registerSelection';
import { selectedRows } from '@/domain/rowSelection';
import { useRowSelection } from '@/ui/useRowSelection';
import { useAppDispatch } from '@/state/hooks';
import type { Budget, Transaction } from '@/domain/types';
import { patchForRow } from '@/domain/transfers';
import { downloadCsv, matchCandidates, txnsCsv } from './register/txnRowMenuShared';
import { deleteEach } from './bulkDelete.logic';
import type { BulkPayeeEdit } from './selectionPayees.logic';
import { t } from './i18n';

export function useRegisterSelection({
  budget,
  budgetId,
  selectedAccountId,
  transactions,
  registerTxns,
  shortcutsBlocked,
  setEditingTxnId,
}: {
  budget: Budget | null | undefined;
  budgetId: string | null | undefined;
  selectedAccountId: string | null;
  /** Every row in scope (selection survives filters). */
  transactions: Transaction[];
  /** The visible register rows: select-all and shift-range work on these. */
  registerTxns: Transaction[];
  /** An editor, row menu or reconcile session owns the keyboard. */
  shortcutsBlocked: boolean;
  setEditingTxnId: (id: string | null) => void;
}) {
  const [updateTransaction] = useUpdateTransactionMutation();
  const [addTransaction] = useAddTransactionMutation();
  const [deleteTransaction] = useDeleteTransactionMutation();
  const dispatch = useAppDispatch();

  // Ranges and select-all work on the visible rows; selection survives
  // filters; a scope switch (rail account change) invalidates stale ids.
  const {
    selectedIds,
    allSelected: allRegisterSelected,
    toggleAll: toggleSelectAllVisible,
    toggleRow,
    pressRow,
    clear: clearSelection,
  } = useRowSelection({ rows: registerTxns, scopeKey: selectedAccountId });

  const selectedTxns = useMemo(() => selectedRows(transactions, selectedIds, (t) => t.id), [transactions, selectedIds]);
  // More-menu enablement (Image #2): Match needs exactly one selectable
  // candidate pair (the row-menu flow stays the multi-candidate picker);
  // Unmatch needs a matched row in the selection.
  const canMatch = useMemo(
    () => !!budget && selectionCanMatch(selectedTxns, (t) => matchCandidates(t, budget)),
    [selectedTxns, budget],
  );
  const hasMatched = selectedTxns.some((t) => t.matchedTransactionId);
  /** Mark-as label direction: all-cleared selection flips to "Mark as Uncleared". */
  const allCleared = selectionAllCleared(selectedTxns);

  // Selection patches (categorize/flag/clear/memo): one mutation per row.
  const patchSelected = useCallback(
    (patch: Partial<TransactionInput>, after?: () => void) => {
      if (!budgetId) return;
      for (const t of selectedTxns) {
        // A transfer between on-budget accounts takes no category: the rest of the patch still applies.
        const rowPatch = budget ? patchForRow(budget.accounts, t, patch) : patch;
        if (rowPatch) void updateTransaction({ budgetId, id: t.id, patch: rowPatch });
      }
      clearSelection();
      after?.();
    },
    [budget, budgetId, selectedTxns, updateTransaction, clearSelection],
  );

  const payeeSelected = useCallback(
    (edit: BulkPayeeEdit) => {
      if (edit.kind === 'none') patchSelected({ payee: '' });
      else if (edit.kind === 'id') patchSelected({ payeeId: edit.id });
      else patchSelected({ payee: edit.name });
    },
    [patchSelected],
  );

  // Clear does NOT approve: approving repaints the row (indigoSoft =
  // unapproved) and clearing must not change the line color.
  const clearSelected = useCallback(
    (cleared?: 'cleared' | 'uncleared' | 'reconciled') => {
      patchSelected({
        cleared: cleared ?? (allCleared ? 'uncleared' : 'cleared'),
      });
    },
    [allCleared, patchSelected],
  );

  const matchSelected = useCallback(() => {
    if (!budgetId || !canMatch) return;
    const [a, b] = selectedTxns;
    void updateTransaction({ budgetId, id: a.id, patch: { matchedTransactionId: b.id } });
    void updateTransaction({ budgetId, id: b.id, patch: { matchedTransactionId: a.id } });
    clearSelection();
  }, [budgetId, canMatch, selectedTxns, updateTransaction, clearSelection]);

  const unmatchSelected = useCallback(() => {
    if (!budgetId) return;
    for (const id of unmatchTargets(selectedTxns, selectedIds)) {
      void updateTransaction({ budgetId, id, patch: { matchedTransactionId: null } });
    }
    clearSelection();
  }, [budgetId, selectedTxns, selectedIds, updateTransaction, clearSelection]);

  const duplicateSelected = useCallback(() => {
    if (!budgetId) return;
    for (const t of selectedTxns) {
      void addTransaction({ budgetId, txn: duplicateDraft(t) });
    }
    clearSelection();
  }, [budgetId, selectedTxns, addTransaction, clearSelection]);

  const memoSelected = () => {
    if (process.env.EXPO_OS === 'web') {
      const memo = window.prompt(t('selection.memoPrompt'), selectedTxns.length === 1 ? (selectedTxns[0].memo ?? '') : '');
      if (memo === null) return;
      patchSelected({ memo });
      return;
    }
    // Native: fall back to the row's inline editor on the first selected row.
    setEditingTxnId(selectedTxns[0]?.id ?? null);
    clearSelection();
  };

  const exportSelected = () => {
    if (!budget) return;
    if (process.env.EXPO_OS === 'web') {
      downloadCsv(`transactions-${todayIso()}.csv`, txnsCsv(selectedTxns, budget));
    }
  };

  const deleteSelected = useCallback(() => {
    if (!budgetId) return;
    if (process.env.EXPO_OS === 'web' && !window.confirm(t('selection.deleteConfirm', { count: selectedTxns.length }))) return;
    const ids = selectedTxns.map((t) => t.id);
    clearSelection();
    // The whole selection leaves the register at once; the requests go out a
    // few at a time and a refused row comes back on the refetch, with one notice.
    dispatch(hideTransactions(budgetId, ids));
    void deleteEach(ids, (id) => deleteTransaction({ budgetId, id }).unwrap()).then((failed) => {
      if (failed.length === 0) return;
      const msg = t('selection.deleteFailed', { count: failed.length });
      if (process.env.EXPO_OS === 'web') window.alert(msg);
      else Alert.alert(msg);
    });
  }, [budgetId, selectedTxns, deleteTransaction, dispatch, clearSelection]);

  // Selection shortcuts (web, Image #2 keycaps): C marks cleared/uncleared,
  // M matches, shift+U unmatches, shift+D duplicates, delete/backspace
  // deletes. Claimed only while a selection exists and no editor, row menu,
  // or reconcile popover owns the interaction; text fields skip so inline
  // typing is untouched.
  useEffect(() => {
    if (process.env.EXPO_OS !== 'web') return undefined;
    if (selectedTxns.length === 0) return undefined;
    if (shortcutsBlocked) return undefined;
    const el = document.activeElement;
    if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || (el as HTMLElement).isContentEditable))
      return undefined;
    const onKey = (ev: KeyboardEvent) => {
      const action = selectionShortcut(ev, { allCleared, hasMatched, canMatch });
      if (!action) return;
      if (action.kind === 'clear') {
        ev.preventDefault();
        clearSelected(action.cleared);
      } else if (action.kind === 'unmatch') unmatchSelected();
      else if (action.kind === 'duplicate') duplicateSelected();
      else if (action.kind === 'match') matchSelected();
      else deleteSelected();
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [
    selectedTxns,
    canMatch,
    hasMatched,
    allCleared,
    shortcutsBlocked,
    clearSelected,
    matchSelected,
    unmatchSelected,
    duplicateSelected,
    deleteSelected,
  ]);

  const moveTargets = budget ? selectionMoveTargets(budget.accounts, selectedTxns) : [];
  const moveToSelected = (accountId: string) => {
    if (!budgetId) return;
    for (const t of selectedTxns) {
      if (t.accountId === accountId) continue;
      void updateTransaction({ budgetId, id: t.id, patch: { accountId } });
    }
    clearSelection();
  };

  // Register row press (web, YNAB register): plain click opens the inline
  // editor; ctrl/cmd-click toggles the row's selection; shift-click selects
  // the whole range from the last-clicked anchor. Modifier keys exist only
  // on web pointer events (RN's responder event doesn't type them).
  const pressRegisterRow = (t: Transaction, e: GestureResponderEvent) => {
    const intent = pressRow(t.id, e);
    if (intent === 'open') {
      // Plain click opens the inline editor; reconciled rows are locked
      // (syscd-app-lqu) and stay non-editable; selection is always allowed.
      if (t.cleared === 'reconciled') return;
      setEditingTxnId(t.id);
      return;
    }
    if (intent !== 'control') setEditingTxnId(null);
  };

  return {
    selectedIds,
    selectedTxns,
    canMatch,
    hasMatched,
    allCleared,
    allRegisterSelected,
    toggleSelectAllVisible,
    patchSelected,
    payeeSelected,
    clearSelected,
    matchSelected,
    unmatchSelected,
    duplicateSelected,
    memoSelected,
    exportSelected,
    deleteSelected,
    moveTargets,
    moveToSelected,
    toggleRow,
    pressRegisterRow,
    clearSelection,
  };
}
