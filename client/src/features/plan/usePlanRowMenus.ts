/**
 * Row / group context menus of the Plan grid: which popover is open, the
 * inline rename field, the pending delete confirmation, and what each menu
 * action does (a menu opened on a checked row acts on the whole selection).
 */
import { useState } from 'react';

import { apiErrorCode, apiErrorMessage } from '@/platform/api/baseQuery';

import {
  useDeleteCategoryMutation,
  useDeleteGroupMutation,
  useRenameCategoryMutation,
  useRenameGroupMutation,
  useSetCategoryAccountMutation,
  useSetCategoryHiddenMutation,
  useSetCategoryPersonMutation,
  useSetGroupAccountMutation,
  useSetGroupPersonMutation,
} from '@/budget/data/api';
import {
  canDeleteCategories,
  canDeleteGroup,
  categoryDeletePlan,
  isBatchTarget,
  menuTargetIds,
  type CategoryDeletePlan,
} from '@/domain/planSelection';
import type { Budget } from '@/domain/types';
import type { BudgetMonth } from '@/domain/zeroSum';
import { t } from './i18n';
import type { PlanSelection } from './usePlanSelection';

export interface RowMenuState {
  id: string;
  kind: 'category' | 'group';
  x: number;
  y: number;
  // xvu: initialRename opens the popover straight into its rename form
  // (right-click trigger) instead of the action list.
  initialRename?: boolean;
}

export function usePlanRowMenus(
  budget: Budget | undefined,
  budgetId: string | null,
  bm: BudgetMonth,
  selection: Pick<PlanSelection, 'checkedRows' | 'clearChecked'>,
  /** On the Archived page the menu's item is Unarchive, so the flag goes the other way. */
  archivedOnly: boolean,
) {
  const [renameCategory] = useRenameCategoryMutation();
  const [deleteCategory] = useDeleteCategoryMutation();
  const [setCategoryHidden] = useSetCategoryHiddenMutation();
  const [setCategoryAccount] = useSetCategoryAccountMutation();
  const [setGroupAccount] = useSetGroupAccountMutation();
  const [setCategoryPerson] = useSetCategoryPersonMutation();
  const [setGroupPerson] = useSetGroupPersonMutation();
  const [renameGroup] = useRenameGroupMutation();
  const [deleteGroup] = useDeleteGroupMutation();
  const [rename, setRename] = useState<{ id: string; kind: 'category' | 'group' } | null>(null);
  const [draftName, setDraftName] = useState('');
  // YNAB's delete wizard: categories that still hold money or transactions wait
  // for the dialog the plan's case calls for.
  const [confirmDelete, setConfirmDelete] = useState<{ ids: string[]; plan: CategoryDeletePlan; error?: string } | null>(
    null,
  );
  // "Move to a category…" on the Deleted categories row: the tombstoned
  // categories whose rows the plan still shows.
  const [strandedMove, setStrandedMove] = useState<{ ids: string[]; plan: CategoryDeletePlan } | null>(null);
  const [menu, setMenu] = useState<RowMenuState | null>(null);
  const [bundleMenu, setBundleMenu] = useState<{ id: string; x: number; y: number } | null>(null);
  const [bundlePop, setBundlePop] = useState<{ x: number; y: number; ids: string[] } | null>(null);
  const { checkedRows, clearChecked } = selection;

  const nameOf = (id: string, kind: 'category' | 'group') =>
    kind === 'group'
      ? (budget?.groups.find((g) => g.id === id)?.name ?? '')
      : (budget?.categories.find((c) => c.id === id)?.name ?? '');

  /**
   * Delete `ids`, all of them to `destination` (undefined = no destination: the
   * assigned money returns to Ready to Assign). The plan comes from loaded
   * data, so a category whose only activity is a scheduled row reads as plain
   * here; the API answers `category_needs_destination` and that row comes back
   * to the dialog instead of being deleted.
   */
  const deleteCategories = (ids: readonly string[], destination?: string) => {
    if (!budgetId || !budget || !canDeleteCategories(budget, ids)) return;
    for (const cid of ids) {
      void deleteCategory({ budgetId, categoryId: cid, destinationId: destination })
        .unwrap()
        .catch((error: unknown) => {
          if (destination === undefined && apiErrorCode(error) === 'category_needs_destination') {
            setConfirmDelete({
              ids: [cid],
              plan: {
                plain: [],
                toRta: [],
                toDestination: [cid],
                dialog: 'destination',
                rtaMoney: 0,
                transactions: 0,
              },
            });
            return;
          }
          setConfirmDelete({ ids: [cid], plan: categoryDeletePlan(budget, [cid]), error: apiErrorMessage(error, t('delete.failed')) });
        });
    }
    if (ids.length > 1) clearChecked();
  };

  return {
    rename,
    draftName,
    setDraftName,
    confirmDelete,
    setConfirmDelete,
    menu,
    setMenu,
    bundleMenu,
    setBundleMenu,
    bundlePop,
    setBundlePop,
    nameOf,

    /** Commit the inline rename field of a category / group row (empty = keep the name). */
    commitRename: () => {
      setRename(null);
      const name = draftName.trim();
      setDraftName('');
      if (!rename || !name || !budgetId) return;
      if (rename.kind === 'category') void renameCategory({ budgetId, categoryId: rename.id, name });
      else void renameGroup({ budgetId, groupId: rename.id, name });
    },

    /** "Assign to…": the group, or the category (the whole selection when it is part of one). */
    assignMenuTo: (m: RowMenuState, userId: string | null) => {
      const { id, kind } = m;
      setMenu(null);
      if (!budgetId) return;
      if (kind === 'group') {
        void setGroupPerson({ budgetId, groupId: id, userId });
        return;
      }
      for (const cid of menuTargetIds(checkedRows, id)) void setCategoryPerson({ budgetId, categoryId: cid, userId });
    },

    /**
     * "Account": the group's label, or the category's own (null = clear the own
     * label so the group's applies — the rule both halves read).
     */
    accountMenuTo: (m: RowMenuState, accountId: string | null) => {
      const { id, kind } = m;
      setMenu(null);
      if (!budgetId) return;
      if (kind === 'group') {
        void setGroupAccount({ budgetId, groupId: id, accountId });
        return;
      }
      for (const cid of menuTargetIds(checkedRows, id)) void setCategoryAccount({ budgetId, categoryId: cid, accountId });
    },

    /** Phone/tablet "Rename": close the menu and turn the row's name into an input. */
    startInlineRename: (m: RowMenuState) => {
      const { id, kind } = m;
      setMenu(null);
      setRename({ id, kind });
      setDraftName(nameOf(id, kind));
    },

    archiveFromMenu: (m: RowMenuState) => {
      setMenu(null);
      if (!budgetId) return;
      const ids = menuTargetIds(checkedRows, m.id);
      for (const cid of ids) void setCategoryHidden({ budgetId, categoryId: cid, hidden: !archivedOnly });
      if (ids.length > 1) clearChecked();
    },

    deleteFromMenu: (m: RowMenuState) => {
      const { id, kind } = m;
      const ids = kind === 'category' && isBatchTarget(checkedRows, id) ? [...checkedRows] : [id];
      // YNAB's three cases (docs/ynab-plan-parity.md §2): only a category that
      // still holds money or rows gets a dialog.
      const plan = kind === 'category' && budget ? categoryDeletePlan(budget, ids) : null;
      setMenu(null);
      if (!budgetId) return;
      if (plan) {
        if (plan.dialog) {
          setConfirmDelete({ ids, plan });
          return;
        }
        deleteCategories(ids);
      } else if (!budget || canDeleteGroup(budget, id)) {
        void deleteGroup({ budgetId, groupId: id });
      }
    },

    /** The desktop popover's rename form (OK / Enter). */
    renameFromMenu: (m: RowMenuState, name: string) => {
      if (!budgetId) return;
      if (m.kind === 'category') void renameCategory({ budgetId, categoryId: m.id, name });
      else void renameGroup({ budgetId, groupId: m.id, name });
    },

    /**
     * "Delete" on the dialog: `destination` is what the person picked (null in
     * the Ready to Assign case). Categories the plan routes to Ready to Assign
     * are deleted without one, so a batch can use both paths at once.
     */
    confirmDeleteNow: (destination: string | null) => {
      if (!confirmDelete) return;
      const { plan } = confirmDelete;
      setConfirmDelete(null);
      if (destination) {
        deleteCategories(plan.toDestination, destination);
        deleteCategories([...plan.plain, ...plan.toRta]);
      } else {
        deleteCategories(confirmDelete.ids);
      }
    },

    strandedMove,
    setStrandedMove,

    /**
     * "Move to a category…" on the Deleted categories row: every tombstoned
     * category the plan still shows sends what it names — and the money left
     * assigned to it — to one destination, through the same delete path.
     */
    startStrandedMove: () => {
      if (!budget) return;
      const everything = (budget.deletedCategories ?? []).map((c) => c.id);
      if (everything.length === 0) return;
      // Only the tombstoned categories that still hold something: money alone
      // or rows naming them. An empty one has nothing to move.
      const pre = categoryDeletePlan(budget, everything);
      const ids = [...pre.toRta, ...pre.toDestination];
      if (ids.length === 0) return;
      setStrandedMove({
        ids,
        plan: { ...pre, plain: [], toRta: [], toDestination: ids, dialog: 'destination' },
      });
    },

    /** The destination picked for the stranded money; every id takes it. */
    confirmStrandedMove: (destination: string) => {
      if (!strandedMove || !budgetId) return;
      const { ids } = strandedMove;
      setStrandedMove(null);
      for (const id of ids) void deleteCategory({ budgetId, categoryId: id, destinationId: destination });
    },
  };
}

export type PlanRowMenus = ReturnType<typeof usePlanRowMenus>;
