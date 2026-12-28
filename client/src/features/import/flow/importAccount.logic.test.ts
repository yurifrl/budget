import { describe, expect, test } from 'bun:test';

import type { AccountRow } from '@/budget/data/rows';
import { accountByFormatName, resolveImportAccount } from './importAccount.logic';

const acc = (id: string, name: string, type: AccountRow['type'] = 'checking', closed = false) => ({ id, name, type, closed });
const pj = acc('pj', 'CONTABILIZEI PJ');
const itau = acc('itau', 'Itau Conta Corrente');
const itauCard = acc('card', 'Itaú Cartão', 'creditCard');
const accounts = [itau, itauCard, pj];

describe('accountByFormatName', () => {
  test('matches the bank in the name, ignoring case and accents', () => {
    expect(accountByFormatName('contabilizei', accounts)?.id).toBe('pj');
    expect(accountByFormatName('contabilizei', [acc('x', 'Contabilizéi')])?.id).toBe('x');
  });

  test('a statement goes to the bank account and a bill to the card', () => {
    expect(accountByFormatName('itau-extrato', accounts)?.id).toBe('itau');
    expect(accountByFormatName('itau-fatura', accounts)?.id).toBe('card');
    expect(accountByFormatName('nubank-fatura', [acc('n', 'Nubank')])).toBeNull();
  });

  test('does not guess: two matches, a closed account, or a generic CSV', () => {
    expect(accountByFormatName('contabilizei', [pj, acc('pj2', 'Contabilizei 2')])).toBeNull();
    expect(accountByFormatName('contabilizei', [acc('old', 'Contabilizei', 'checking', true)])).toBeNull();
    expect(accountByFormatName('csv', accounts)).toBeNull();
  });
});

describe('resolveImportAccount', () => {
  const base = { accounts, pickedId: null, linkedId: undefined, rememberedId: null, format: 'contabilizei' as const };

  test('order: pick, deep link, last used, bank name', () => {
    expect(resolveImportAccount({ ...base, pickedId: 'card', linkedId: 'itau', rememberedId: 'pj' })).toMatchObject({ id: 'card', suggested: false });
    expect(resolveImportAccount({ ...base, linkedId: 'itau', rememberedId: 'pj' })).toMatchObject({ id: 'itau', suggested: false });
    expect(resolveImportAccount({ ...base, rememberedId: 'itau' })).toMatchObject({ id: 'itau', suggested: true });
    expect(resolveImportAccount(base)).toEqual({ id: 'pj', name: 'CONTABILIZEI PJ', suggested: true });
  });

  test('a remembered account that is gone falls back to the name', () => {
    expect(resolveImportAccount({ ...base, rememberedId: 'deleted' })?.id).toBe('pj');
  });

  test('no suggestion before a file is loaded or while the memory is read', () => {
    expect(resolveImportAccount({ ...base, format: null })).toBeNull();
    expect(resolveImportAccount({ ...base, rememberedId: undefined })).toBeNull();
    expect(resolveImportAccount({ ...base, accounts: undefined })).toBeNull();
  });
});
