import { expect, test } from 'bun:test';

import { ispbOfBankCode } from './bank-codes';
import { BANKS, bankNameOfCode, COMMON_BANKS } from './bank-names';

test('every bank has a name and a code that bank-codes knows, once', () => {
  expect(BANKS.filter((bank) => !bank.name.trim() || ispbOfBankCode(bank.code) === null)).toEqual([]);
  expect(new Set(BANKS.map((bank) => bank.code)).size).toBe(BANKS.length);
  expect(BANKS.length).toBeGreaterThan(400);
  expect(BANKS.slice(0, COMMON_BANKS.length)).toEqual([...COMMON_BANKS]);
});

test('bankNameOfCode', () => {
  expect(bankNameOfCode('341')).toBe('Itaú');
  expect(bankNameOfCode('269')).toBe('BANCO HSBC S.A.');
  expect(bankNameOfCode('999')).toBeNull();
});
