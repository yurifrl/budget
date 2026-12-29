import { describe, expect, test } from 'bun:test';

import { documentCheckDigitsFit, IDENTITY_FIELDS, readIdentityText } from './account-identity';

describe('readIdentityText', () => {
  test('accepts what a person types', () => {
    expect(readIdentityText('holderName', '  Ana   Souza ')).toBe('Ana Souza');
    expect(readIdentityText('document', '123.456.789-09')).toBe('12345678909');
    expect(readIdentityText('document', '12.345.678/0001-95')).toBe('12345678000195');
    expect(readIdentityText('bank', '1')).toBe('001');
    expect(readIdentityText('branch', '1234-5')).toBe('1234');
    expect(readIdentityText('accountNumber', '0010946-6')).toBe('10946-6');
  });

  test('blank or null clears; unreadable is undefined, never a silent clear', () => {
    for (const field of IDENTITY_FIELDS) {
      expect(readIdentityText(field, null)).toBeNull();
      expect(readIdentityText(field, '   ')).toBeNull();
    }
    expect(readIdentityText('document', '123.456.789')).toBeUndefined();
    expect(readIdentityText('bank', 'Itau')).toBeUndefined();
    expect(readIdentityText('branch', '123456')).toBeUndefined();
    expect(readIdentityText('accountNumber', '341/0001/12345-6')).toBeUndefined();
  });

  test('a stored value reads back as itself (a backup is restored through it)', () => {
    const stored = [
      ['document', '********844'],
      ['document', '***********127'],
      ['document', '12ABC34501DE35'],
      ['bank', '001'],
      ['branch', '0001'],
      ['branch', '**34'],
      ['accountNumber', '*****1-7'],
      ['accountNumber', '12345-X'],
      ['accountNumber', '109466'],
      ['holderName', 'Ana Souza'],
    ] as const;
    for (const [field, value] of stored) expect(readIdentityText(field, value)).toBe(value);
  });
});

test('documentCheckDigitsFit: CPF, CNPJ and alphanumeric CNPJ; hidden positions cannot be checked', () => {
  for (const good of ['12345678909', '52998224725', '12345678000195', '00000000000191', '12ABC34501DE35']) expect(documentCheckDigitsFit(good), good).toBe(true);
  for (const bad of ['12345678900', '12345678919', '11111111111', '12345678000196', '12345678000185', '12ABC34501DE36']) expect(documentCheckDigitsFit(bad), bad).toBe(false);
  expect(documentCheckDigitsFit('********900')).toBe(true);
});

test('a name is cut at the length a backup carries, never inside a character', () => {
  expect(readIdentityText('holderName', 'a'.repeat(301))).toBe('a'.repeat(200));
  expect(readIdentityText('holderName', `${'a'.repeat(199)}😀`)).toBe('a'.repeat(199));
});
