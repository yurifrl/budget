import { describe, expect, test } from 'bun:test';

import type { TransferPayeeGroup, TransferPayeeRow } from '@/budget/data/api';
import type { Account } from '@/domain/types';

import {
  defaultTransferAccount,
  payeeCount,
  rowMatchLabel,
  targetAccounts,
  transferCountLabel,
  unmatchedRowIds,
} from './transferPayees.logic';

const account = (id: string, over: Partial<Account> = {}): Account =>
  ({
    id,
    name: id,
    type: 'checking',
    group: 'CASH',
    onBudget: true,
    clearedBalance: 0,
    unclearedBalance: 0,
    workingBalance: 0,
    reconciledBalance: null,
    ...over,
  }) as Account;

const row = (id: string, over: Partial<TransferPayeeRow> = {}): TransferPayeeRow => ({
  transaction_id: id,
  account_id: 'a1',
  account_name: 'Conta',
  date: '2026-12-01',
  amount: -1000,
  bank_label: null,
  matched: false,
  candidate_count: 0,
  bank_text: null,
  metadata: null,
  ...over,
});

const group = (over: Partial<TransferPayeeGroup> = {}): TransferPayeeGroup => ({
  payee_id: 'p1',
  payee_name: 'Yuri',
  answer: null,
  rows: [row('t1')],
  total: -1000,
  first_date: '2026-12-01',
  last_date: '2026-12-01',
  matched: 0,
  ambiguous: 0,
  unmatched: 1,
  suggested_account_id: null,
  ...over,
});

describe('payee counts', () => {
  test('the tab counts payees and their waiting rows together, as the label says', () => {
    const groups = [group(), group({ payee_id: 'p2', rows: [row('t2'), row('t3')] })];
    expect(payeeCount(groups)).toEqual({ payees: 2, transactions: 3 });
    expect(transferCountLabel({ payees: 12, transactions: 340 })).toBe('12 payees / 340 transactions');
    expect(transferCountLabel({ payees: 1, transactions: 1 })).toBe('1 payee / 1 transaction');
  });
});

describe('target accounts', () => {
  test('closed and off-budget accounts are never offered', () => {
    const all = [
      account('open'),
      account('closed', { group: 'CLOSED' }),
      account('off', { onBudget: false }),
    ];
    expect(targetAccounts(all).map((a) => a.id)).toEqual(['open']);
  });

  test('the picker starts on the answer account, else the Jev suggestion, else nothing', () => {
    const targets = [account('a1'), account('a2')];
    expect(
      defaultTransferAccount({ answer: { kind: 'transfer', account_id: 'a1' }, suggested_account_id: 'a2' }, targets),
    ).toBe('a1');
    expect(
      defaultTransferAccount({ answer: { kind: 'transfer', account_id: 'gone' }, suggested_account_id: 'a2' }, targets),
    ).toBe('a2');
    expect(defaultTransferAccount({ answer: null, suggested_account_id: 'a2' }, targets)).toBe('a2');
    expect(defaultTransferAccount({ answer: { kind: 'transfer', account_id: null }, suggested_account_id: null }, targets)).toBeNull();
  });
});

describe('match status', () => {
  test('only rows with no candidate at all can have the other side created', () => {
    const g = group({
      rows: [
        row('matched', { matched: true, candidate_count: 1 }),
        row('ambiguous', { candidate_count: 2 }),
        row('unmatched', { candidate_count: 0 }),
      ],
    });
    expect(unmatchedRowIds(g)).toEqual(['unmatched']);
    expect(rowMatchLabel(g.rows[0]!)).toBe('match');
    expect(rowMatchLabel(g.rows[1]!)).toBe('several matches');
    expect(rowMatchLabel(g.rows[2]!)).toBe('no match');
  });
});
