import { expect, test } from 'bun:test';
import { accountGroupForType } from './account-group';

test('card-like types belong in the CREDIT group', () => {
  expect(accountGroupForType('creditCard')).toBe('CREDIT');
  expect(accountGroupForType('lineOfCredit')).toBe('CREDIT');
});

test('every other type belongs in the CASH group', () => {
  for (const type of ['checking', 'savings', 'cash', 'otherAsset', 'otherLiability', 'mortgage', 'autoLoan', 'studentLoan', 'personalLoan', 'medicalDebt', 'otherDebt']) {
    expect(accountGroupForType(type)).toBe('CASH');
  }
});

test('an unknown type never becomes a card', () => {
  expect(accountGroupForType('nonsense')).toBe('CASH');
});
