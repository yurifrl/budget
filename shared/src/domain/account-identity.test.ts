import { describe, expect, test } from 'bun:test';

import { IDENTITY_FIELDS, readIdentityText } from './account-identity';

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
