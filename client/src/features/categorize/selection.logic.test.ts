import { describe, expect, test } from 'bun:test';

import {
  selectableRows,
  selectionBarBottom,
  selectionContentPad,
  selectionTotal,
} from './selection.logic';

describe('selectableRows', () => {
  const rows = { none: ['n1', 'n2'], bundle: ['b1'] };
  test('None selects its rows, Bundles the open card\'s rows', () => {
    expect(selectableRows('none', rows)).toEqual(['n1', 'n2']);
    expect(selectableRows('bundles', rows)).toEqual(['b1']);
  });
  test('One by one and Transfers select nothing', () => {
    expect(selectableRows('one', rows)).toEqual([]);
    expect(selectableRows('transfers', rows)).toEqual([]);
  });
});

describe('selectionTotal', () => {
  test('sums signed milliunits', () => {
    expect(selectionTotal([{ amount: -18_900 }, { amount: -1_100 }, { amount: 5_000 }])).toBe(-15_000);
  });
  test('nothing selected is zero', () => {
    expect(selectionTotal([])).toBe(0);
  });
});

describe('selectionBarBottom', () => {
  test('sits at the bottom with no toast', () => {
    expect(selectionBarBottom({ accept: false, matcher: false })).toBe(14);
  });
  test('goes above one toast, and above both when both are up', () => {
    const one = selectionBarBottom({ accept: true, matcher: false });
    const two = selectionBarBottom({ accept: true, matcher: true });
    expect(one).toBeGreaterThan(18 + 38);
    expect(selectionBarBottom({ accept: false, matcher: true })).toBe(one);
    expect(two).toBeGreaterThan(one + 38);
  });
  test('content room clears the bar, more on a phone', () => {
    expect(selectionContentPad(14, false)).toBeGreaterThanOrEqual(14 + 46);
    expect(selectionContentPad(14, true)).toBeGreaterThan(selectionContentPad(14, false));
  });
});
