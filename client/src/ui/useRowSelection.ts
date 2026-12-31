/**
 * useRowSelection: the multi-select state of a list (the account register,
 * Categorize's rows): the checked ids and the shift-click anchor, with the
 * shared rules of `domain/rowSelection`. Row checkbox toggles; web
 * ctrl/cmd-click toggles, shift-click selects the range from the anchor; the
 * head checkbox selects every row shown. The caller owns the bulk actions.
 *
 * `rows` are the rows shown, in order: ranges and select-all work on them.
 * With `prune`, ids that leave `rows` (answered, re-read away) leave the
 * selection too, so a bulk action can never reach a row that is not shown.
 * A change of `scopeKey` (another account, another tab) clears it.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import type { GestureResponderEvent } from 'react-native';

import {
  allRowsSelected,
  pressOnRowControl,
  pruneSelection,
  rowPressIntent,
  selectRange,
  toggleAllVisible,
  toggleId,
  type SelectableRow,
} from '@/domain/rowSelection';

/** Modifier keys and DOM nodes of a web press; RN's responder event does not type them. */
type WebPress = {
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
  target?: { closest?: (selector: string) => unknown };
  currentTarget?: unknown;
};

export function useRowSelection({
  rows,
  scopeKey,
  prune = false,
}: {
  rows: readonly SelectableRow[];
  scopeKey?: unknown;
  prune?: boolean;
}) {
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(() => new Set());
  // Shift-click range anchor (web, YNAB register): the last row the user
  // clicked or toggled; the next shift-click selects everything between.
  const [anchorId, setAnchorId] = useState<string | null>(null);

  /** A new bulk selection starts a new range, just like a scope change. */
  const selectOnly = useCallback((ids: readonly string[]) => {
    setSelectedIds(new Set(ids));
    setAnchorId(null);
  }, []);
  const clear = useCallback(() => selectOnly([]), [selectOnly]);

  useEffect(clear, [clear, scopeKey]);

  useEffect(() => {
    if (prune) setSelectedIds((prev) => pruneSelection(prev, rows));
  }, [prune, rows]);

  const allSelected = useMemo(() => allRowsSelected(rows, selectedIds), [rows, selectedIds]);

  const toggleAll = useCallback(() => {
    setSelectedIds((prev) => toggleAllVisible(prev, rows, allRowsSelected(rows, prev)));
  }, [rows]);

  /** Flip one row or extend a range, then make this row the next anchor. */
  const toggleRow = useCallback(
    (id: string, extend = false) => {
      setSelectedIds((prev) => (extend ? selectRange(prev, rows, anchorId, id) : toggleId(prev, id)));
      setAnchorId(id);
      // Shift-click extends the page's text selection in the browser: drop it.
      if (extend && typeof window !== 'undefined') window.getSelection?.()?.removeAllRanges();
    },
    [rows, anchorId],
  );

  /**
   * A press on the row body. Web ctrl/cmd-click toggles, shift-click ranges
   * from the anchor; returns 'open' when the press is the row's own plain
   * press (the caller decides what that does) and 'control' when it landed
   * on one of the row's own controls (a chip, a picker): nothing changes.
   */
  const pressRow = useCallback(
    (
      id: string,
      e: GestureResponderEvent,
      { disabled = false, anchorOnOpen = false }: { disabled?: boolean; anchorOnOpen?: boolean } = {},
    ): 'open' | 'range' | 'toggle' | 'control' => {
      const press = e as unknown as WebPress;
      const intent = rowPressIntent(process.env.EXPO_OS === 'web', press);
      if (intent === 'open') {
        if (anchorOnOpen && !disabled) setAnchorId(id);
        return intent;
      }
      if (disabled || pressOnRowControl(press.target, press.currentTarget)) return 'control';
      toggleRow(id, intent === 'range');
      return intent;
    },
    [toggleRow],
  );

  return { selectedIds, allSelected, toggleAll, toggleRow, pressRow, selectOnly, clear };
}

/** What a list hands its rows and its head: the checked ids and the presses. */
export type RowSelection = Pick<
  ReturnType<typeof useRowSelection>,
  'selectedIds' | 'allSelected' | 'toggleRow' | 'pressRow' | 'toggleAll'
>;

/**
 * Web: shift+mousedown on a row's empty area would start a text selection
 * across the page; preventing it keeps shift-click a pure range select. Typed
 * targets (inputs) are left alone. react-native-web forwards onMouseDown to
 * the DOM, but View's props do not declare it, hence the cast.
 */
export const noShiftTextSelect = {
  onMouseDown: (e: { shiftKey?: boolean; target?: { tagName?: string }; preventDefault: () => void }) => {
    const tag = e.target?.tagName?.toUpperCase();
    if (e.shiftKey && tag !== 'INPUT' && tag !== 'TEXTAREA') e.preventDefault();
  },
} as unknown as Record<string, never>;
