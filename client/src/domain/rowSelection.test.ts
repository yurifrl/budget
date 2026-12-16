import { describe, expect, test } from 'bun:test';

import {
  allRowsSelected,
  pressOnRowControl,
  pruneSelection,
  rowPressIntent,
  selectedRows,
  selectRange,
  toggleAllVisible,
  toggleId,
} from './rowSelection';

const rows = ['r0', 'r1', 'r2', 'r3', 'r4'].map((id) => ({ id }));
const sorted = (s: ReadonlySet<string>) => [...s].sort();

describe('toggleId', () => {
  test('adds a missing id, removes a present one, never mutates', () => {
    const prev = new Set(['a']);
    expect(sorted(toggleId(prev, 'b'))).toEqual(['a', 'b']);
    expect(sorted(toggleId(prev, 'a'))).toEqual([]);
    expect(sorted(prev)).toEqual(['a']);
  });
});

describe('selectRange (shift-click)', () => {
  test('selects everything between the anchor and the clicked row, either direction', () => {
    expect(sorted(selectRange(new Set(), rows, 'r1', 'r3'))).toEqual(['r1', 'r2', 'r3']);
    expect(sorted(selectRange(new Set(), rows, 'r3', 'r1'))).toEqual(['r1', 'r2', 'r3']);
  });
  test('unions into the existing selection', () => {
    expect(sorted(selectRange(new Set(['r4', 'zz']), rows, 'r0', 'r1'))).toEqual(['r0', 'r1', 'r4', 'zz']);
  });
  test('no anchor, or an anchor no longer visible, ranges from the first row', () => {
    expect(sorted(selectRange(new Set(), rows, null, 'r2'))).toEqual(['r0', 'r1', 'r2']);
    expect(sorted(selectRange(new Set(), rows, 'hidden', 'r2'))).toEqual(['r0', 'r1', 'r2']);
  });
  test('a clicked row that is not in the list (index -1) selects only up to the anchor', () => {
    // lo = min(-1, anchor) = -1, hi = anchor: rows[-1] is skipped.
    expect(sorted(selectRange(new Set(), rows, 'r1', 'nope'))).toEqual(['r0', 'r1']);
  });
});

describe('select all', () => {
  test('allRowsSelected: every visible row checked; false for an empty register', () => {
    expect(allRowsSelected(rows, new Set(rows.map((r) => r.id)))).toBe(true);
    expect(allRowsSelected(rows, new Set(['r0']))).toBe(false);
    expect(allRowsSelected([], new Set(['r0']))).toBe(false);
  });
  test('checking unions the visible rows into the selection', () => {
    expect(sorted(toggleAllVisible(new Set(['hidden']), rows.slice(0, 2), false))).toEqual(['hidden', 'r0', 'r1']);
  });
  test('unchecking removes only the visible rows, keeping hidden selections', () => {
    expect(sorted(toggleAllVisible(new Set(['hidden', 'r0', 'r1']), rows.slice(0, 2), true))).toEqual(['hidden']);
  });
});

describe('rowPressIntent', () => {
  const none = { ctrlKey: false, metaKey: false, shiftKey: false };
  test('plain click (and any native press) opens the editor', () => {
    expect(rowPressIntent(true, none)).toBe('open');
    expect(rowPressIntent(true, {})).toBe('open');
    expect(rowPressIntent(false, { shiftKey: true, ctrlKey: true })).toBe('open');
  });
  test('shift ranges (even with ctrl/cmd); ctrl or cmd alone toggles', () => {
    expect(rowPressIntent(true, { ...none, shiftKey: true })).toBe('range');
    expect(rowPressIntent(true, { ctrlKey: true, metaKey: false, shiftKey: true })).toBe('range');
    expect(rowPressIntent(true, { ...none, ctrlKey: true })).toBe('toggle');
    expect(rowPressIntent(true, { ...none, metaKey: true })).toBe('toggle');
  });
});

describe('selectRange after the anchor row left the list', () => {
  test('the anchor was answered away: the range starts at the first row still shown', () => {
    const after = rows.filter((r) => r.id !== 'r1');
    expect(sorted(selectRange(new Set(), after, 'r1', 'r3'))).toEqual(['r0', 'r2', 'r3']);
  });
});

describe('pruneSelection', () => {
  test('drops ids that left the list, keeps the rest', () => {
    expect(sorted(pruneSelection(new Set(['r0', 'gone', 'r2']), rows))).toEqual(['r0', 'r2']);
  });
  test('returns the same set when nothing left (no re-render)', () => {
    const prev = new Set(['r0', 'r1']);
    expect(pruneSelection(prev, rows)).toBe(prev);
    const empty = new Set<string>();
    expect(pruneSelection(empty, [])).toBe(empty);
  });
  test('an emptied list clears the selection', () => {
    expect(sorted(pruneSelection(new Set(['r0']), []))).toEqual([]);
  });
});

describe('selectedRows', () => {
  test('list order, only rows still shown', () => {
    const id = (r: { id: string }) => r.id;
    expect(selectedRows(rows, new Set(['r3', 'gone', 'r0']), id).map(id)).toEqual(['r0', 'r3']);
    expect(selectedRows(rows, new Set(), id)).toEqual([]);
  });
});

describe('pressOnRowControl', () => {
  const el = (hit: unknown) => ({ closest: () => hit });
  test('a press on a control inside the row belongs to that control', () => {
    const row = { name: 'row' };
    expect(pressOnRowControl(el({ name: 'chip' }), row)).toBe(true);
  });
  test('a press on the row itself or its empty area is the row\'s', () => {
    const row = { name: 'row' };
    expect(pressOnRowControl(el(row), row)).toBe(false);
    expect(pressOnRowControl(el(null), row)).toBe(false);
    expect(pressOnRowControl(null, row)).toBe(false);
    expect(pressOnRowControl({}, row)).toBe(false);
  });
});
