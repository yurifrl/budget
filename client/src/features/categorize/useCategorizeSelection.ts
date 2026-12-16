/**
 * Multi-select on the Categorize page (the account register's model, through
 * the shared `useRowSelection`): the None rows or the open bundle card's rows,
 * and the selection bar's bulk actions. Both ride the page's accept flow, so
 * one toast and ONE Undo cover the whole batch:
 * "Categorize as…" files every selected row with the picked category, and
 * "Leave uncategorized" moves them all to the strip.
 *
 * The selection holds only rows on screen: it is cleared when the tab or the
 * open bundle changes, rows that leave the list (answered, re-read away) leave
 * it, and the page is keyed by budget so a budget switch starts empty. Escape
 * clears it (not while typing in a field).
 */

import { useEffect, useMemo } from 'react';

import type { CategorizeQueueRow } from '@/budget/data/api';
import { selectedRows } from '@/domain/rowSelection';
import { onEscapeKey } from '@/ui/escapeToClose';
import { useRowSelection } from '@/ui/useRowSelection';

import { isTypingTarget } from './keys.logic';
import type { PickedCategory } from './page.logic';
import { selectableRows, selectionTotal } from './selection.logic';
import type { CategorizeViewMode } from './tabs.logic';
import type { CategorizeAccept } from './useCategorizeAccept';

const rowId = (row: CategorizeQueueRow) => row.transaction_id;

export function useCategorizeSelection({
  view,
  noneRows,
  bundleRows,
  openBundleKey,
  accept,
  idle,
}: {
  view: CategorizeViewMode;
  noneRows: readonly CategorizeQueueRow[];
  /** The open bundle card's rows on screen. */
  bundleRows: readonly CategorizeQueueRow[];
  openBundleKey: string | null;
  accept: Pick<CategorizeAccept, 'fileRows' | 'skipRows'>;
  /** No request in flight and the list is not reloading: bulk actions may run. */
  idle: boolean;
}) {
  const rows = selectableRows(view, { none: noneRows, bundle: bundleRows });
  const ids = useMemo(() => rows.map((row) => ({ id: row.transaction_id })), [rows]);
  const selection = useRowSelection({ rows: ids, scopeKey: `${view}:${openBundleKey ?? ''}`, prune: true });
  const chosen = useMemo(() => selectedRows(rows, selection.selectedIds, rowId), [rows, selection.selectedIds]);
  const { clear } = selection;
  const active = chosen.length > 0;

  useEffect(() => {
    if (!active || process.env.EXPO_OS !== 'web' || typeof document === 'undefined') return undefined;
    const onKey = (e: KeyboardEvent) => {
      if (isTypingTarget(e.target as HTMLElement | null)) return;
      onEscapeKey(e, clear, (fn) => setTimeout(fn, 0));
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [active, clear]);

  const categorize = (category: PickedCategory) => {
    if (!idle || !active) return;
    void accept.fileRows(chosen, category);
    clear();
  };

  const leave = () => {
    if (!idle || !active) return;
    if (accept.skipRows(chosen)) clear();
  };

  return {
    selection,
    /** The selected rows on screen, in list order. */
    rows: chosen,
    /** Their signed total, in integer milliunits. */
    total: selectionTotal(chosen),
    categorize,
    leave,
    clear,
  };
}

export type CategorizeSelection = ReturnType<typeof useCategorizeSelection>;
