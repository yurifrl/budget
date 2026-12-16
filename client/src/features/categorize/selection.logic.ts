/**
 * Multi-select on the Categorize page: which rows a selection may reach on
 * each tab, the selection's total and where the selection bar sits among the
 * page's toasts. The checked-id rules themselves are the shared
 * `@/domain/rowSelection`.
 */

import type { CategorizeViewMode } from './tabs.logic';

/**
 * The rows a selection may reach on this tab: the None rows, or the open bundle
 * card's rows. One by one is keyboard-driven and Transfers has its own answers.
 */
export function selectableRows<T>(view: CategorizeViewMode, tabRows: { none: readonly T[]; bundle: readonly T[] }): readonly T[] {
  if (view === 'none') return tabRows.none;
  if (view === 'bundles') return tabRows.bundle;
  return [];
}

/** The selected rows' signed total, in integer milliunits. */
export function selectionTotal(rows: readonly { amount: number }[]): number {
  return rows.reduce((sum, row) => sum + row.amount, 0);
}

/** The toast's own bottom offset, its room (height + gap) and the stacked matcher toast's lift (`toastHostStacked`). */
const TOAST_BOTTOM = 18;
const TOAST_ROOM = 46;
const TOAST_STACK = 64;
/** The bar's bottom offset with no toast up (the register's). */
const BAR_BOTTOM = 14;

/**
 * Where the selection bar sits: at the bottom, or above the page's toasts
 * when they are up (the accept toast at the bottom, the matcher's above it),
 * so it never covers them.
 */
export function selectionBarBottom(toasts: { accept: boolean; matcher: boolean }): number {
  const up = (toasts.accept ? 1 : 0) + (toasts.matcher ? 1 : 0);
  return up === 0 ? BAR_BOTTOM : TOAST_BOTTOM + TOAST_ROOM + (up - 1) * TOAST_STACK;
}

/**
 * The scroll content's bottom room with the bar up: the bar (it may wrap to
 * two lines on a phone) plus whatever sits under it, so the last row can
 * scroll clear of it.
 */
export function selectionContentPad(barBottom: number, phone: boolean): number {
  return barBottom + (phone ? 120 : 72);
}
