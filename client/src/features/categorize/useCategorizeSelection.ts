/**
 * Multi-select on the Categorize page (the account register's model, through
 * the shared `useRowSelection`), on the two tabs that list queue rows: None,
 * and the open bundle card on Bundles. "Categorize as…" files every selected
 * row with the picked category, "Leave uncategorized" moves them all to the
 * strip. (Transfers answers a whole source or pair at once: no selection.)
 *
 * Every bulk action rides the page's accept flow: one toast, ONE Undo step.
 * The selection holds only rows on screen: it is cleared when the tab or the
 * open bundle changes, rows that leave the list (answered, re-read away) leave
 * it, and the page is keyed by budget so a budget switch starts empty. Escape
 * clears it (not while typing in a field).
 */

import { useEffect, useMemo } from 'react';

import type { CategorizeQueueRow } from '@/budget/data/api';
import { milliToCents } from '@/budget/data/mapping';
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
  accept: CategorizeAccept;
  /** No request in flight and the list is not reloading: bulk actions may run. */
  idle: boolean;
}) {
  const queueRows = selectableRows(view, { none: noneRows, bundle: bundleRows });
  const ids = useMemo(() => queueRows.map((row) => ({ id: rowId(row) })), [queueRows]);
  const scopeKey = `${view}:${openBundleKey ?? ''}`;
  const selection = useRowSelection({ rows: ids, scopeKey, prune: true });
  const chosen = useMemo(() => selectedRows(queueRows, selection.selectedIds, rowId), [queueRows, selection.selectedIds]);
  const { clear } = selection;
  const count = chosen.length;
  const active = count > 0;

  useEffect(() => {
    if (!active || process.env.EXPO_OS !== 'web' || typeof document === 'undefined') return undefined;
    const onKey = (e: KeyboardEvent) => {
      if (isTypingTarget(e.target as HTMLElement | null)) return;
      onEscapeKey(e, clear, (fn) => setTimeout(fn, 0));
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [active, clear]);

  /** Run a bulk action on what is selected now, then clear: the rows leave the list as it runs. */
  const act = (run: () => unknown) => {
    if (!idle || !active) return;
    run();
    clear();
  };

  return {
    selection,
    count,
    /** The selected rows' signed total, in cents. */
    totalCents: milliToCents(selectionTotal(chosen)),
    clear,
    /** None and Bundles: the selected queue rows and their actions. */
    queue: {
      rows: chosen,
      categorize: (category: PickedCategory) => act(() => void accept.fileRows(chosen, category)),
      leave: () => act(() => accept.skipRows(chosen)),
    },
  };
}

export type CategorizeSelection = ReturnType<typeof useCategorizeSelection>;
