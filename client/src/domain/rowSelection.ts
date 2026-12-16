/**
 * Pure multi-select rules for any list of rows (the account register,
 * Categorize's rows): the checked-id set (toggle, shift-range, select all,
 * pruning rows that left the list) and what a row press means (web,
 * YNAB register: ctrl/cmd-click toggles, shift-click ranges). The state lives
 * in `ui/useRowSelection`; feature rules (bulk actions) stay in each feature.
 */

/** Any row with a stable id. */
export type SelectableRow = { readonly id: string };

/** Checkbox / ctrl-click: flip one id. */
export function toggleId(prev: ReadonlySet<string>, id: string): Set<string> {
  const next = new Set(prev);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  return next;
}

/**
 * Shift-click (web, YNAB register): select everything between the anchor (the
 * last row the user clicked or toggled) and the clicked row, added to the
 * current selection. No anchor, or one that is no longer visible, ranges from
 * the first row.
 */
export function selectRange(
  prev: ReadonlySet<string>,
  rows: readonly SelectableRow[],
  anchorId: string | null,
  clickedId: string,
): Set<string> {
  const idx = rows.findIndex((r) => r.id === clickedId);
  const anchorIdx = anchorId ? rows.findIndex((r) => r.id === anchorId) : 0;
  const lo = Math.min(idx, Math.max(anchorIdx, 0));
  const hi = Math.max(idx, Math.max(anchorIdx, 0));
  const next = new Set(prev);
  for (let i = lo; i <= hi; i += 1) {
    const row = rows[i];
    if (row) next.add(row.id);
  }
  return next;
}

/** Header checkbox state: every visible row is selected. */
export function allRowsSelected(rows: readonly SelectableRow[], selectedIds: ReadonlySet<string>): boolean {
  return rows.length > 0 && rows.every((t) => selectedIds.has(t.id));
}

/**
 * Select-all (syscd-app-vnwz): the header checkbox covers every visible row.
 * Checking unions into the selection; unchecking removes only the visible
 * rows, keeping any hidden selections.
 */
export function toggleAllVisible(
  prev: ReadonlySet<string>,
  rows: readonly SelectableRow[],
  allSelected: boolean,
): Set<string> {
  const next = new Set(prev);
  if (allSelected) {
    for (const t of rows) next.delete(t.id);
  } else {
    for (const t of rows) next.add(t.id);
  }
  return next;
}

/**
 * Drop the ids no longer in `rows` (answered, re-read away). Returns `prev`
 * itself when nothing left, so a state setter can skip the re-render.
 */
export function pruneSelection(prev: ReadonlySet<string>, rows: readonly SelectableRow[]): ReadonlySet<string> {
  if (prev.size === 0) return prev;
  const present = new Set(rows.map((r) => r.id));
  let gone = false;
  for (const id of prev) if (!present.has(id)) gone = true;
  if (!gone) return prev;
  return new Set([...prev].filter((id) => present.has(id)));
}

/** The selected rows, in list order: only rows in `rows`, whatever the id set holds. */
export function selectedRows<T>(rows: readonly T[], selectedIds: ReadonlySet<string>, idOf: (row: T) => string): T[] {
  return selectedIds.size === 0 ? [] : rows.filter((r) => selectedIds.has(idOf(r)));
}

/**
 * Row press (web, YNAB register): a plain click is the row's own action (the
 * register opens its inline editor); ctrl/cmd-click toggles the row's
 * selection; shift-click selects the whole range from the last-clicked anchor.
 * Modifier keys exist only on web pointer events.
 */
export function rowPressIntent(
  web: boolean,
  mod: { ctrlKey?: boolean; metaKey?: boolean; shiftKey?: boolean },
): 'open' | 'range' | 'toggle' {
  if (!web || (!mod.ctrlKey && !mod.metaKey && !mod.shiftKey)) return 'open';
  return mod.shiftKey ? 'range' : 'toggle';
}

/** What a row's own controls render as on web: a press on one of them is that control's, not the row's. */
export const ROW_CONTROL_SELECTOR =
  'input, textarea, select, button, a, [role="button"], [role="checkbox"], [role="link"], [role="combobox"]';

/**
 * True when a press inside a row landed on one of its own controls (a chip, a
 * picker, a button): that control acts, the row's selection does not change.
 */
export function pressOnRowControl<E>(
  target: { closest?: (selector: string) => E | null } | null | undefined,
  row: E | null | undefined,
): boolean {
  const hit = target?.closest?.(ROW_CONTROL_SELECTOR) ?? null;
  return hit !== null && hit !== row;
}
