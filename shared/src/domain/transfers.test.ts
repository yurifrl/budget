import { describe, expect, test } from 'bun:test';
import { cardLinks, isInternalTransferPayee, isTransferToOnBudget, transferPayeeName } from './transfers';

const accounts = [
  { name: 'QA Cash', onBudget: true },
  { name: 'Itau Conta Corrente', onBudget: true },
  { name: 'House', onBudget: false },
];

describe('transfer payees', () => {
  test('transferPayeeName builds the canonical payee', () => {
    expect(transferPayeeName('QA Cash')).toBe('Transfer : QA Cash');
  });

  test('on-budget peer is an internal transfer (no category needed)', () => {
    expect(isInternalTransferPayee('Transfer : Itau Conta Corrente', accounts)).toBe(true);
    expect(isInternalTransferPayee('Transfer : ITAU conta corrente', accounts)).toBe(true);
  });

  test('off-budget peer, unknown peer and plain payees are not', () => {
    expect(isInternalTransferPayee('Transfer : House', accounts)).toBe(false);
    expect(isInternalTransferPayee('Transfer : Nowhere', accounts)).toBe(false);
    expect(isInternalTransferPayee('Padaria', accounts)).toBe(false);
  });
});

describe('isTransferToOnBudget', () => {
  const accounts = [
    { id: 'chk', onBudget: true },
    { id: 'sav', onBudget: true },
    { id: 'house', onBudget: false },
  ];

  test('a pointer to another on-budget account: the money stays in the budget', () => {
    expect(isTransferToOnBudget(accounts, 'chk', 'sav')).toBe(true);
    // The register has always looked at the peer only: a leg on an off-budget account pointing at an on-budget one counts.
    expect(isTransferToOnBudget(accounts, 'house', 'chk')).toBe(true);
  });

  test('an off-budget peer, an unknown account, no pointer or its own account: no', () => {
    expect(isTransferToOnBudget(accounts, 'chk', 'house')).toBe(false);
    expect(isTransferToOnBudget(accounts, 'chk', 'gone')).toBe(false);
    expect(isTransferToOnBudget(accounts, 'chk', null)).toBe(false);
    expect(isTransferToOnBudget(accounts, 'chk', undefined)).toBe(false);
    expect(isTransferToOnBudget(accounts, 'chk', 'chk')).toBe(false);
  });
});

describe('the pairs "Transfer" on one card links', () => {
  const links = (rows: string[], partners: Record<string, string>) => cardLinks(rows, (id) => partners[id]);

  test('rows without another side are left out', () => {
    expect(links(['a', 'b'], { a: 'x' })).toEqual({ pairs: [['a', 'x']], linked: new Set(['a']) });
  });

  test('two rows that want the same other side make one pair, for the first', () => {
    expect(links(['a', 'b'], { a: 'x', b: 'x' })).toEqual({ pairs: [['a', 'x']], linked: new Set(['a']) });
  });

  test('a pair with both sides on the card is one pair and two rows', () => {
    expect(links(['a', 'b'], { a: 'b', b: 'a' })).toEqual({ pairs: [['a', 'b']], linked: new Set(['a', 'b']) });
  });
});
