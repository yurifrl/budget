/**
 * State and actions of the Manage Payees screen: the payee list query, the
 * selection with its per-payee drafts (name, merge target),
 * and every mutation. The panes render from the returned object.
 */

import { useMemo, useRef, useState } from 'react';

import { apiErrorMessage } from '@/platform/api/baseQuery';
import { useAppSelector } from '@/state/hooks';
import type { PayeeAnswer } from '@shared/domain/payees';

import {
  useAddPayeeMutation,
  useDeletePayeeMutation,
  useGetPayeesWithTransfersQuery,
  useMergePayeesManyMutation,
  useRenamePayeeMutation,
  useSetPayeeAnswerMutation,
  useSetPayeeHiddenMutation,
} from '@/budget/data/api';
import type { PayeeAdminRow } from '@/budget/data/rows';
import { useBudgetModel } from '@/state/useBudgetModel';
import { selectActiveMonth } from '@/state/ui';
import { useCreateCategory } from '@/state/useCreateCategory';
import { useEscapeToClose } from '@/ui/escapeToClose';
import { useRowSelection } from '@/ui/useRowSelection';
import { t } from './i18n';
import { useGetPayeeMergeHistoryQuery } from './mergeHistory.api';
import { isSelectablePayee, selectablePayees, type MergeRequest } from './merge.logic';
import { answerResultLines, mergeCandidatesFor, renameToCommit } from './payees.logic';
import { closedAccountIds } from './renameRules.logic';
import { useDirectoryReview } from './useDirectoryReview';
import { useMergeUndo } from './useMergeUndo';

export type PayeeAdmin = ReturnType<typeof usePayeeAdmin>;

export function usePayeeAdmin(autoSelect: boolean) {
  const { budget: modelBudget, budgetId: activeBudgetId } = useBudgetModel();
  const budgetId = activeBudgetId ?? '';
  const scope = { budgetId };
  const payees = useGetPayeesWithTransfersQuery(scope, { skip: !budgetId });

  const [renamePayee] = useRenamePayeeMutation();
  const [setHidden] = useSetPayeeHiddenMutation();
  const [setPayeeAnswer, answerState] = useSetPayeeAnswerMutation();
  const [mergePayeesMany, mergeState] = useMergePayeesManyMutation();
  const mergeUndo = useMergeUndo(budgetId);
  const history = useGetPayeeMergeHistoryQuery(scope, { skip: !budgetId });
  const [deletePayee] = useDeletePayeeMutation();
  const [addPayee] = useAddPayeeMutation();
  const { createCategory } = useCreateCategory();

  // The budget the pickers read (categories, groups, accounts): the loaded
  // model, only while it is the active budget's.
  const pickerBudget = modelBudget && modelBudget.id === budgetId ? modelBudget : undefined;
  const activeMonth = useAppSelector((s) => selectActiveMonth(s));

  const [search, setSearch] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [nameDraft, setNameDraft] = useState<string | null>(null);
  const [showTxns, setShowTxns] = useState(false);
  const [newName, setNewName] = useState('');
  const [error, setError] = useState<string | null>(null);
  // Rename conflict (409) shown under the name field, separate from the banner.
  const [nameError, setNameError] = useState<string | null>(null);
  // What the last saved answer did, as sentences: shown under the card until
  // the next save or another payee is selected.
  const [answerLines, setAnswerLines] = useState<string[]>([]);
  // The open merge dialog: the payees being merged, the candidates offered
  // when it is a single payee, and whether it came from the list selection.
  const [mergeDialog, setMergeDialog] = useState<{
    payees: PayeeAdminRow[];
    candidates: PayeeAdminRow[];
    fromSelection: boolean;
  } | null>(null);
  const [mergeError, setMergeError] = useState<string | null>(null);
  // Latest name draft, readable synchronously so blur-after-Enter can't
  // re-commit the same rename.
  const nameDraftRef = useRef<string | null>(null);

  const all = useMemo(() => payees.currentData ?? [], [payees.currentData]);
  const closedIds = useMemo(() => closedAccountIds(pickerBudget?.accounts ?? []), [pickerBudget]);
  const review = useDirectoryReview(budgetId, all, closedIds, search);
  const { groups } = review;

  const selectable = useMemo(() => selectablePayees(groups.payees), [groups.payees]);
  const selectionRows = useMemo(() => selectable.map((p) => ({ id: p.id })), [selectable]);
  const selection = useRowSelection({ rows: selectionRows, scopeKey: budgetId + review.filter, prune: true });
  const selectedPayees = useMemo(
    () => selectable.filter((p) => selection.selectedIds.has(p.id)),
    [selectable, selection.selectedIds],
  );
  useEscapeToClose(selection.clear, selection.selectedIds.size > 0);

  const selected = all.find((p) => p.id === selectedId) ?? (autoSelect ? groups.payees[0] : null) ?? null;
  const mergeCandidates = mergeCandidatesFor(all, selected);

  // Reset the detail pane together with the selection; selectById lets the
  // add-row path select a freshly created row it doesn't have an object for.
  const selectById = (id: string | null) => {
    setSelectedId(id);
    setNameDraft(null);
    nameDraftRef.current = null;
    setShowTxns(false);
    setMergeDialog(null);
    setMergeError(null);
    setError(null);
    setNameError(null);
    setAnswerLines([]);
  };

  const select = (p: PayeeAdminRow) => selectById(p.id);

  /** Typing in the name field: track the draft and drop stale errors. */
  const editName = (v: string) => {
    nameDraftRef.current = v;
    setNameDraft(v);
    setNameError(null);
    setError(null);
  };

  const commitRename = async () => {
    if (!selected) return;
    const draft = nameDraftRef.current;
    nameDraftRef.current = null;
    setNameDraft(null);
    const name = renameToCommit(draft, selected.name);
    if (name == null) return;
    try {
      await renamePayee({ budgetId, payeeId: selected.id, name }).unwrap();
    } catch (err) {
      // The draft was already cleared above, so the field reverts to the saved name.
      const message = apiErrorMessage(err, t('error.rename'));
      if ((err as { status?: unknown } | null)?.status === 409) setNameError(message);
      else setError(message);
    }
  };

  /** Create a payee from the list pane's inline add row; select it after. */
  const addNewPayee = async () => {
    const name = newName.trim();
    if (!name) return;
    try {
      const row = await addPayee({ budgetId, name }).unwrap();
      setNewName('');
      setSearch('');
      review.setFilter('all');
      selectById(row.id);
    } catch (err) {
      setError(apiErrorMessage(err, t('error.add')));
    }
  };

  const toggleHidden = async () => {
    if (!selected) return;
    try {
      await setHidden({ budgetId, payeeId: selected.id, hidden: !selected.hidden }).unwrap();
    } catch (err) {
      setError(apiErrorMessage(err, t('error.update')));
    }
  };

  /**
   * Set, change or clear the payee's standing answer (budget-oe8f). One call:
   * the server stores it and applies it to the rows waiting for it, and says
   * what it did — shown under the card.
   */
  const saveAnswer = async (answer: PayeeAnswer | null) => {
    if (!selected) return;
    setError(null);
    setAnswerLines([]);
    try {
      const result = await setPayeeAnswer({ budgetId, payeeId: selected.id, answer }).unwrap();
      setAnswerLines(answerResultLines(result, selected.answer));
    } catch (err) {
      setError(apiErrorMessage(err, t('error.answer')));
    }
  };

  const doDelete = async () => {
    if (!selected) return;
    try {
      await deletePayee({ budgetId, payeeId: selected.id }).unwrap();
      setSelectedId(null);
    } catch (err) {
      setError(apiErrorMessage(err, t('error.delete')));
    }
  };

  /**
   * Delete semantics per YNAB: with transactions, deleting would orphan
   * them — offer a merge into a surviving payee instead. Without
   * transactions, soft-delete straight away.
   */
  const tryDelete = () => {
    if (!selected) return;
    if (selected.transaction_count > 0) openMerge();
    else void doDelete();
  };

  /** Standalone "Merge into…" (detail pane) and the delete fallback. */
  const openMerge = () => {
    if (!selected) return;
    setMergeError(null);
    setMergeDialog({
      payees: [selected],
      candidates: mergeCandidatesFor(all, selected),
      fromSelection: false,
    });
  };

  /** "Merge…" on the list selection bar. */
  const openSelectionMerge = () => {
    if (selectedPayees.length < 2) return;
    setMergeError(null);
    setMergeDialog({
      payees: selectedPayees,
      candidates: all.filter(isSelectablePayee),
      fromSelection: true,
    });
  };

  const cancelMerge = () => {
    setMergeDialog(null);
    setMergeError(null);
  };

  const doMerge = async (request: MergeRequest) => {
    setMergeError(null);
    try {
      const result = await mergePayeesMany({
        budgetId,
        targetPayeeId: request.targetPayeeId,
        sourcePayeeIds: request.sourcePayeeIds,
        ...(request.name ? { name: request.name } : {}),
      }).unwrap();
      const fromSelection = mergeDialog?.fromSelection ?? false;
      setMergeDialog(null);
      review.clearMessage();
      if (fromSelection) selection.clear();
      review.setFilter('consolidated');
      setSearch('');
      selectById(result.target_id);
      mergeUndo.showMerged(result);
    } catch (err) {
      setMergeError(apiErrorMessage(err, t('error.merge')));
    }
  };

  const busy = payees.isLoading || review.loading;

  return {
    budgetId,
    all,
    selectById,
    clearSelected: () => selectById(null),
    pickerBudget,
    activeMonth,
    createCategory,
    busy,
    search,
    setSearch: (value: string) => {
      selectById(null);
      setSearch(value);
    },
    newName,
    setNewName,
    addNewPayee,
    groups,
    canCategorize: !!selected && groups.pending.has(selected.id),
    review,
    changeFilter: (value: typeof review.filter) => {
      selectById(null);
      review.setFilter(value);
    },
    consolidateProposals: (items: Parameters<typeof review.consolidate>[0]) => {
      selectById(null);
      selection.clear();
      setSearch('');
      void review.consolidate(items);
    },
    askJev: () => {
      selectById(null);
      setSearch('');
      void review.ask(selectedPayees);
    },
    closedIds,
    selectedId: selected?.id ?? null,
    selected,
    select,
    error: error ?? (payees.isError ? t('directory.loadError') : null),
    setError,
    nameDraft,
    nameError,
    editName,
    commitRename,
    showTxns,
    setShowTxns,
    saveAnswer,
    answerSaving: answerState.isLoading,
    answerLines,
    toggleHidden,
    mergeCandidates,
    selection,
    selectedPayees,
    selectedCount: selectedPayees.length,
    openSelectionMerge,
    mergeDialog,
    mergeError,
    mergeBusy: mergeState.isLoading,
    openMerge,
    cancelMerge,
    doMerge,
    tryDelete,
    mergeUndo,
    undoFromHistory: async (id: string) => {
      review.clearMessage();
      await mergeUndo.undoFromHistory(id);
      selectById(null);
    },
    mergeHistory: history.data?.merges ?? [],
    mergeHistoryLoading: history.isLoading,
    mergeHistoryError: history.error ? apiErrorMessage(history.error, t('error.mergeHistory')) : null,
  };
}
