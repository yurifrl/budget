import { describe, expect, test } from 'bun:test';

import {
  duplicateDraft,
  selectionAllCleared,
  selectionCanMatch,
  selectionMoveTargets,
  selectionShortcut,
  unmatchTargets,
} from './registerSelection';
import type { Account, Transaction } from './types';

const row = (id: string, over: Partial<Transaction> = {}): Transaction =>
  ({ id, accountId: 'a1', cleared: 'uncleared', approved: true, ...over }) as Transaction;

describe('selection flags', () => {
  test('allCleared: non-empty and nothing uncleared (reconciled counts as cleared)', () => {
    expect(selectionAllCleared([])).toBe(false);
    expect(selectionAllCleared([row('a', { cleared: 'cleared' }), row('b', { cleared: 'reconciled' })])).toBe(true);
    expect(selectionAllCleared([row('a', { cleared: 'cleared' }), row('b')])).toBe(false);
  });
  test('canMatch: exactly two unmatched rows where the second is a candidate of the first', () => {
    const a = row('a');
    const b = row('b');
    const yes = () => [b];
    const no = () => [] as Transaction[];
    expect(selectionCanMatch([a, b], yes)).toBe(true);
    expect(selectionCanMatch([a, b], no)).toBe(false);
    expect(selectionCanMatch([a], yes)).toBe(false);
    expect(selectionCanMatch([a, b, row('c')], yes)).toBe(false);
    expect(selectionCanMatch([row('a', { matchedTransactionId: 'x' }), b], yes)).toBe(false);
    expect(selectionCanMatch([a, row('b', { matchedTransactionId: 'x' })], yes)).toBe(false);
  });
  test('canMatch asks for the candidates of the first selected row', () => {
    const seen: string[] = [];
    selectionCanMatch([row('a'), row('b')], (t) => {
      seen.push(t.id);
      return [];
    });
    expect(seen).toEqual(['a']);
  });
});

describe('selectionMoveTargets', () => {
  const accounts = [
    { id: 'a1', name: 'Checking', group: 'CASH' },
    { id: 'a2', name: 'Card', group: 'CREDIT' },
    { id: 'a3', name: 'Old', group: 'CLOSED' },
  ] as unknown as Account[];
  test('open accounts none of the selected rows already sit in', () => {
    expect(selectionMoveTargets(accounts, [row('x', { accountId: 'a1' })])).toEqual([{ id: 'a2', name: 'Card', disabled: false }]);
    expect(selectionMoveTargets(accounts, [row('x', { accountId: 'a1' }), row('y', { accountId: 'a2' })])).toEqual([]);
    expect(selectionMoveTargets(accounts, [])).toEqual([
      { id: 'a1', name: 'Checking', disabled: false },
      { id: 'a2', name: 'Card', disabled: false },
    ]);
  });
});

describe('unmatchTargets', () => {
  test('each matched row, then its partner unless the partner is selected too', () => {
    const sel = [row('a', { matchedTransactionId: 'p' }), row('b'), row('c', { matchedTransactionId: 'd' }), row('d', { matchedTransactionId: 'c' })];
    expect(unmatchTargets(sel, new Set(['a', 'b', 'c', 'd']))).toEqual(['a', 'p', 'c', 'd']);
  });
});

describe('duplicateDraft', () => {
  test('copies the row, defaulting a missing memo and flag', () => {
    const t = row('a', {
      accountId: 'a9', date: '2026-01-02', payee: 'Shop', categoryId: 'c1', memo: undefined as unknown as string,
      outflow: 5, inflow: 0, cleared: 'cleared', approved: false, repeat: 'monthly',
    });
    expect(duplicateDraft(t)).toEqual({
      accountId: 'a9', date: '2026-01-02', payee: 'Shop', categoryId: 'c1', memo: '',
      outflowCents: 5, inflowCents: 0, cleared: 'cleared', approved: false, flag: null, repeat: 'monthly',
    });
    expect(duplicateDraft({ ...t, flag: 'red', memo: 'm' }).flag).toBe('red');
    expect(duplicateDraft({ ...t, flag: 'red', memo: 'm' }).memo).toBe('m');
  });
});

describe('selectionShortcut', () => {
  const key = (k: string, over: Record<string, boolean> = {}) => ({ key: k, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...over });
  const flags = { allCleared: false, hasMatched: true, canMatch: true };
  test('cmd/ctrl/alt chords are never claimed', () => {
    expect(selectionShortcut(key('c', { metaKey: true }), flags)).toBeNull();
    expect(selectionShortcut(key('c', { ctrlKey: true }), flags)).toBeNull();
    expect(selectionShortcut(key('Delete', { altKey: true }), flags)).toBeNull();
  });
  test('C flips cleared by the all-cleared flag, with or without shift', () => {
    expect(selectionShortcut(key('c'), flags)).toEqual({ kind: 'clear', cleared: 'cleared' });
    expect(selectionShortcut(key('C', { shiftKey: true }), { ...flags, allCleared: true })).toEqual({ kind: 'clear', cleared: 'uncleared' });
  });
  test('shift+U unmatches only when something is matched', () => {
    expect(selectionShortcut(key('U', { shiftKey: true }), flags)).toEqual({ kind: 'unmatch' });
    expect(selectionShortcut(key('u', { shiftKey: true }), { ...flags, hasMatched: false })).toBeNull();
    expect(selectionShortcut(key('u'), flags)).toBeNull();
  });
  test('shift+D duplicates; plain d does nothing', () => {
    expect(selectionShortcut(key('D', { shiftKey: true }), flags)).toEqual({ kind: 'duplicate' });
    expect(selectionShortcut(key('d'), flags)).toBeNull();
  });
  test('M matches only without shift and only when matchable', () => {
    expect(selectionShortcut(key('m'), flags)).toEqual({ kind: 'match' });
    expect(selectionShortcut(key('M', { shiftKey: true }), flags)).toBeNull();
    expect(selectionShortcut(key('m'), { ...flags, canMatch: false })).toBeNull();
  });
  test('Delete and Backspace delete (shift too)', () => {
    expect(selectionShortcut(key('Delete'), flags)).toEqual({ kind: 'delete' });
    expect(selectionShortcut(key('Backspace', { shiftKey: true }), flags)).toEqual({ kind: 'delete' });
  });
  test('other keys are ignored', () => {
    expect(selectionShortcut(key('x'), flags)).toBeNull();
  });
});
