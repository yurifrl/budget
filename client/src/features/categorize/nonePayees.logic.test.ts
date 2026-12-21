import { describe, expect, test } from 'bun:test';

import type { CategorizeQueueRow } from '@/budget/data/api';

import { groupNoneRows, NO_PAYEE_KEY, noneAllLoaded, noneCount, noneCountLabel } from './nonePayees.logic';

const row = (id: string, over: Partial<CategorizeQueueRow> = {}): CategorizeQueueRow => ({
  transaction_id: id,
  date: '2026-12-01',
  amount: -1000,
  account_id: 'a1',
  account_name: 'Conta',
  payee_id: 'p1',
  payee: 'Padaria',
  memo: null,
  raw_bank_description: null,
  merchant: null,
  state: 'no_suggestion',
  suggestions: [],
  ...over,
});

describe('groupNoneRows', () => {
  test('groups by payee_id, summing amounts and taking the date range', () => {
    const groups = groupNoneRows([
      row('t1', { date: '2026-12-05', amount: -1000 }),
      row('t2', { date: '2026-12-01', amount: -2500 }),
      row('t3', { date: '2026-12-10', amount: -500 }),
    ]);
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({
      key: 'p1',
      payeeId: 'p1',
      payee: 'Padaria',
      total: -4000,
      from: '2026-12-01',
      to: '2026-12-10',
    });
    expect(groups[0].rows.map((r) => r.transaction_id)).toEqual(['t1', 't2', 't3']);
  });

  test('puts every row with no payee into one group', () => {
    const groups = groupNoneRows([
      row('t1', { payee_id: null, payee: null }),
      row('t2', { payee_id: null, payee: null, amount: -300 }),
      row('t3', { payee_id: 'p1', payee: 'Padaria' }),
    ]);
    expect(groups).toHaveLength(2);
    const none = groups.find((g) => g.payeeId === null);
    expect(none?.key).toBe(NO_PAYEE_KEY);
    expect(none?.payeeId).toBeNull();
    expect(none?.payee).toBeNull();
    expect(none?.total).toBe(-1300);
    expect(none?.rows.map((r) => r.transaction_id)).toEqual(['t1', 't2']);
  });

  test('sorts by row count descending, then payee name', () => {
    const groups = groupNoneRows([
      row('s1', { payee_id: 'small', payee: 'Zebra' }),
      row('a1', { payee_id: 'big-b', payee: 'Beta' }),
      row('a2', { payee_id: 'big-b', payee: 'Beta' }),
      row('b1', { payee_id: 'big-a', payee: 'Alpha' }),
      row('b2', { payee_id: 'big-a', payee: 'Alpha' }),
      row('b3', { payee_id: 'big-a', payee: 'Alpha' }),
    ]);
    expect(groups.map((g) => g.payee)).toEqual(['Alpha', 'Beta', 'Zebra']);
  });
});

describe('noneCount', () => {
  test('counts payees (cards) and transactions', () => {
    const groups = groupNoneRows([
      row('t1', { payee_id: 'p1', payee: 'Padaria' }),
      row('t2', { payee_id: 'p1', payee: 'Padaria' }),
      row('t3', { payee_id: 'p2', payee: 'Uber' }),
      row('t4', { payee_id: null, payee: null }),
    ]);
    expect(noneCount(groups)).toEqual({ payees: 3, transactions: 4 });
    expect(noneCount([])).toEqual({ payees: 0, transactions: 0 });
  });
});

describe('noneCountLabel', () => {
  test('shows the whole-queue transaction count while only part is loaded', () => {
    const count = { payees: 119, transactions: 200 };
    expect(noneAllLoaded(count, 7750)).toBe(false);
    expect(noneCountLabel(count, 7750)).toBe(7750);
  });

  test('shows payees / transactions once every row is loaded', () => {
    const groups = groupNoneRows([
      row('t1', { payee_id: 'p1', payee: 'Padaria' }),
      row('t2', { payee_id: 'p2', payee: 'Uber' }),
    ]);
    const count = noneCount(groups);
    expect(noneAllLoaded(count, 2)).toBe(true);
    expect(noneCountLabel(count, 2)).toBe('2 payees / 2 transactions');
  });
});
