import { describe, expect, test } from 'bun:test';

import type { PayeeAdminRow } from '@/budget/data/rows';
import {
  defaultKeptId,
  isSelectablePayee,
  mergeHistoryNames,
  mergePreviewRows,
  mergeRequest,
  mergeUndoneMessage,
  selectablePayees,
} from './merge.logic';

const payee = (over: Partial<PayeeAdminRow> = {}): PayeeAdminRow => ({
  id: 'p1',
  name: 'Padaria',
  transfer_account_id: null,
  deleted: false,
  hidden: false,
  answer: null,
  rename_match_type: null,
  rename_condition: null,
  transaction_count: 0,
  last_used_date: null,
  inferred_category_id: null,
  inferred_category_name: null,
  ...over,
});

describe('isSelectablePayee / selectablePayees', () => {
  test('live, non-transfer payees only', () => {
    const live = payee({ id: 'a' });
    const transfer = payee({ id: 'b', transfer_account_id: 'acc-1' });
    const deleted = payee({ id: 'c', deleted: true });
    expect(isSelectablePayee(live)).toBe(true);
    expect(isSelectablePayee(transfer)).toBe(false);
    expect(isSelectablePayee(deleted)).toBe(false);
    expect(selectablePayees([live, transfer, deleted])).toEqual([live]);
  });
});

describe('defaultKeptId', () => {
  test('keeps the payee with the most transactions', () => {
    expect(
      defaultKeptId([
        payee({ id: 'a', transaction_count: 2 }),
        payee({ id: 'b', transaction_count: 7 }),
        payee({ id: 'c', transaction_count: 3 }),
      ]),
    ).toBe('b');
  });

  test('ties keep the first in order; empty is null', () => {
    expect(
      defaultKeptId([
        payee({ id: 'a', transaction_count: 4 }),
        payee({ id: 'b', transaction_count: 4 }),
      ]),
    ).toBe('a');
    expect(defaultKeptId([])).toBeNull();
  });
});

describe('mergePreviewRows', () => {
  test('one line per merged payee using the kept name draft', () => {
    const rows = [
      payee({ id: 'a', name: 'Uber UBER' }),
      payee({ id: 'b', name: 'Uber' }),
      payee({ id: 'c', name: 'DL *Uber' }),
    ];
    expect(mergePreviewRows(rows, 'b', '  Uber Brazil ')).toEqual([
      { id: 'a', from: 'Uber UBER', to: 'Uber Brazil' },
      { id: 'c', from: 'DL *Uber', to: 'Uber Brazil' },
    ]);
  });

  test('falls back to the kept stored name; null without a kept payee', () => {
    const rows = [payee({ id: 'a', name: 'Uber' }), payee({ id: 'b', name: 'Uber Trip' })];
    expect(mergePreviewRows(rows, 'a', '   ')).toEqual([{ id: 'b', from: 'Uber Trip', to: 'Uber' }]);
    expect(mergePreviewRows(rows, null, 'Uber')).toEqual([]);
    expect(mergePreviewRows(rows, 'missing', 'Uber')).toEqual([]);
  });
});

describe('mergeRequest', () => {
  const rows = [payee({ id: 'a', name: 'Uber' }), payee({ id: 'b', name: 'Uber Trip' })];

  test('keeps the chosen target, sends the rest as sources', () => {
    expect(mergeRequest(rows, 'a', 'Uber')).toEqual({
      targetPayeeId: 'a',
      sourcePayeeIds: ['b'],
    });
  });

  test('sends the trimmed name only when it differs from the kept name', () => {
    expect(mergeRequest(rows, 'a', ' Uber Brazil ')).toEqual({
      targetPayeeId: 'a',
      sourcePayeeIds: ['b'],
      name: 'Uber Brazil',
    });
    expect(mergeRequest(rows, 'a', ' Uber ')).toEqual({
      targetPayeeId: 'a',
      sourcePayeeIds: ['b'],
    });
  });

  test('cannot run with fewer than two payees, no target or an empty name', () => {
    expect(mergeRequest([rows[0]], 'a', 'Uber')).toBeNull();
    expect(mergeRequest(rows, null, 'Uber')).toBeNull();
    expect(mergeRequest(rows, 'missing', 'Uber')).toBeNull();
    expect(mergeRequest(rows, 'a', '   ')).toBeNull();
  });
});

describe('mergeHistoryNames', () => {
  test('sources into the target', () => {
    expect(
      mergeHistoryNames({
        target_name: 'Uber',
        sources: [
          { id: 'a', name: 'Uber Trip', transaction_count: 2 },
          { id: 'b', name: 'DL *Uber', transaction_count: 1 },
        ],
      }),
    ).toBe('Uber Trip, DL *Uber → Uber');
  });

  test('target alone when there are no sources', () => {
    expect(mergeHistoryNames({ target_name: 'Uber', sources: [] })).toBe('Uber');
  });
});

describe('mergeUndoneMessage', () => {
  test('says how many payees came back, or that nothing did', () => {
    expect(mergeUndoneMessage({ restored_payees: 1 })).toBe('1 payee restored.');
    expect(mergeUndoneMessage({ restored_payees: 2 })).toBe('2 payees restored.');
    expect(mergeUndoneMessage({ restored_payees: 0 })).toBe('Nothing could be put back.');
  });
});
