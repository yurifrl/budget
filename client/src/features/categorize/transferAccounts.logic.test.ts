import { describe, expect, test } from 'bun:test';

import type { TransferSuggestion } from '@/budget/data/api';

import type { TransferGroupView, TransferItem } from './transfer.logic';
import { pickTransferAccount, transferAccountTabs, transfersForAccount } from './transferAccounts.logic';

const CHECKING = 'acc-checking';
const SAVINGS = 'acc-savings';
const CARD = 'acc-card';
const CASH = 'acc-cash';

const accounts = [
  { id: CHECKING, name: 'Checking' },
  { id: SAVINGS, name: 'Savings' },
  { id: CARD, name: 'Card' },
  { id: CASH, name: 'Cash' },
];

const item = (id: string, own: string, other: string): TransferItem => ({
  transaction_id: id,
  date: '2026-11-20',
  amount: -4200,
  account_id: own,
  account_name: own,
  payee_id: null,
  payee: 'Move',
  confidence: 0.9,
  transferAccountId: other,
  transferAccountName: other,
  side: 'to',
  onBudget: true,
});

const group = (key: string, items: TransferItem[]): TransferGroupView => ({
  key,
  heading: key,
  pair: key,
  transferAccountId: items[0]!.transferAccountId,
  side: 'to',
  items,
  total: items.reduce((sum, row) => sum + row.amount, 0),
});

const leg = (id: string, account: string) => ({
  transaction_id: id,
  account_id: account,
  account_name: account,
  date: '2026-11-20',
  amount: -1000,
  payee_name: null,
  bank_label: null,
  untouched: true,
  bank_text: null,
  named_account_id: null,
});

const suggestion = (id: string, own: string, others: string[]): TransferSuggestion => ({
  id,
  confidence: 'sure',
  basis: 'unique',
  leg: leg(id, own),
  candidates: others.map((account, i) => ({ ...leg(`${id}-c${i}`, account), days_apart: 0 })),
});

// Checking → Savings (two answers), Card → Checking (one answer).
const groups = [
  group('chk-sav', [item('t1', CHECKING, SAVINGS), item('t2', CHECKING, SAVINGS)]),
  group('card-chk', [item('t3', CARD, CHECKING)]),
];
// A sure pair Savings → Card, and a row on Cash still to pick between Checking and Card.
const suggestions = [suggestion('s1', SAVINGS, [CARD]), suggestion('s2', CASH, [CHECKING, CARD])];

describe('transfersForAccount', () => {
  test('keeps what involves the account on either side', () => {
    const checking = transfersForAccount(groups, suggestions, CHECKING);
    expect(checking.groups.map((g) => g.key)).toEqual(['chk-sav', 'card-chk']);
    expect(checking.suggestions.map((s) => s.id)).toEqual(['s2']);

    const savings = transfersForAccount(groups, suggestions, SAVINGS);
    expect(savings.groups.map((g) => g.key)).toEqual(['chk-sav']);
    expect(savings.suggestions.map((s) => s.id)).toEqual(['s1']);
  });

  test('an account with nothing gets nothing', () => {
    const none = transfersForAccount(groups, suggestions, 'acc-other');
    expect(none.groups).toEqual([]);
    expect(none.suggestions).toEqual([]);
  });
});

describe('transferAccountTabs', () => {
  test('one tab per account with something, in account order, counting both sides', () => {
    expect(transferAccountTabs(accounts, groups, suggestions, null)).toEqual([
      { id: CHECKING, name: 'Checking', count: 4 },
      { id: SAVINGS, name: 'Savings', count: 3 },
      { id: CARD, name: 'Card', count: 3 },
      { id: CASH, name: 'Cash', count: 1 },
    ]);
  });

  test('an account with nothing has no tab unless it is the selected one', () => {
    const fewer = transferAccountTabs(accounts, [groups[0]!], [], null);
    expect(fewer.map((tab) => tab.id)).toEqual([CHECKING, SAVINGS]);
    const kept = transferAccountTabs(accounts, [groups[0]!], [], CASH);
    expect(kept.map((tab) => [tab.id, tab.count])).toEqual([
      [CHECKING, 2],
      [SAVINGS, 2],
      [CASH, 0],
    ]);
  });

  test('nothing to answer: no tabs', () => {
    expect(transferAccountTabs(accounts, [], [], null)).toEqual([]);
  });
});

describe('pickTransferAccount', () => {
  const tabs = [
    { id: CHECKING, name: 'Checking', count: 0 },
    { id: SAVINGS, name: 'Savings', count: 2 },
  ];

  test('the requested account wins when it has a tab', () => {
    expect(pickTransferAccount(tabs, CHECKING)).toBe(CHECKING);
  });

  test('else the first account with something to answer', () => {
    expect(pickTransferAccount(tabs, null)).toBe(SAVINGS);
    expect(pickTransferAccount(tabs, 'unknown')).toBe(SAVINGS);
  });

  test('null when no account has anything', () => {
    expect(pickTransferAccount([{ id: CHECKING, name: 'Checking', count: 0 }], null)).toBeNull();
    expect(pickTransferAccount([], null)).toBeNull();
  });
});
