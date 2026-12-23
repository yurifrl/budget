import { test, expect } from 'bun:test';
import type { Transaction } from '@/domain/types';
import { flowRows } from './flows.logic';
test('one counterparty across accounts keeps refunds separate and only counts a transfer once', () => {
  const accounts = new Map([
    ['a', 'Itaú'],
    ['b', 'Nubank'],
  ]);
  const base = { payee: 'Uber', counterpartyKey: 'merchant', accountId: 'a', inflow: 0, outflow: 500 };
  const rows = [
    { ...base, id: '1' },
    { ...base, id: '2', accountId: 'b', outflow: 3200 },
    { ...base, id: '3', outflow: 0, inflow: 100 },
    { ...base, id: '4', peerId: '5', transferAccountId: 'b' },
    { ...base, id: '5', peerId: '4', accountId: 'b', transferAccountId: 'a', outflow: 0, inflow: 500 },
  ] as Transaction[];
  const groups = flowRows(rows, 'party', accounts, '?');
  expect(groups.map((g) => g.amount)).toEqual([-3700, 100, -500]);
  expect(groups[2].items[0].direction).toBe('Itaú → Nubank');
});

test('payments without a Pluggy identity fall back to the resolved payee', () => {
  const rows = ['1', '2'].map((id) => ({
    id,
    payeeId: 'merchant',
    payee: 'Uber',
    accountId: 'a',
    inflow: 0,
    outflow: 100,
  })) as Transaction[];
  expect(flowRows(rows, 'party', new Map(), '?').map((g) => g.amount)).toEqual([-200]);
});

test('document and bank account grouping use distinct keys, never a displayed suffix', () => {
  const rows = ['a', 'b'].map((accountKey) => ({
    id: accountKey,
    accountKey,
    documentKey: 'shared',
    accountSuffix: '0042',
    outflow: 500,
    inflow: 0,
  })) as Transaction[];
  expect(flowRows(rows, 'document', new Map(), '?')).toHaveLength(1);
  expect(flowRows(rows, 'bank', new Map(), '?')).toHaveLength(2);
});
