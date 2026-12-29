import { afterEach, describe, expect, test } from 'bun:test';

import type { AccountIdentity } from '@/budget/data/api';
import { setLocale } from '@shared/i18n';
import { bankOptions, identityForm, savedText, settledDraft, sourceNote } from './identity.logic';

afterEach(() => setLocale('en'));

const EMPTY: AccountIdentity = {
  document: null, document_type: null, document_source: null,
  bank_code: null, ispb: null, bank_source: null,
  branch: null, branch_source: null,
  account_number: null, account_number_source: null,
  holder_name: null, holder_name_source: null,
};
const BANK: AccountIdentity = {
  document: '********909', document_type: 'cpf', document_source: 'bank',
  bank_code: '341', ispb: '60701190', bank_source: 'bank',
  branch: '0001', branch_source: 'bank',
  account_number: '10946-6', account_number_source: 'bank',
  holder_name: 'ANA SOUZA', holder_name_source: 'bank',
};

describe('savedText', () => {
  test('shows documents with punctuation (hidden digits kept) and the bank by name', () => {
    expect(savedText('document', BANK)).toBe('***.***.**9-09');
    expect(savedText('document', { ...BANK, document: '12345678000195' })).toBe('12.345.678/0001-95');
    expect(savedText('bank', BANK)).toBe('341 · Itaú');
    expect(savedText('bank', { ...BANK, bank_code: '999' })).toBe('999');
    expect(savedText('bank', { ...BANK, bank_code: null })).toBe('ISPB 60701190');
    expect(savedText('bank', EMPTY)).toBe('');
  });
});

describe('identityForm', () => {
  test('no draft, or a draft that says the same value, sends nothing', () => {
    expect(identityForm(BANK, {}).edit).toEqual({});
    const same = { document: '***.***.**9-09', bank: '341', branch: '1', accountNumber: ' 0010946-6 ', holderName: 'ANA  SOUZA' };
    expect(identityForm(BANK, same)).toEqual({ errors: {}, changed: [], edit: {} });
    expect(identityForm(EMPTY, { branch: '  ' }).edit).toEqual({});
  });

  test('sends only what changed, in stored form; an emptied field is null', () => {
    const form = identityForm(BANK, { document: '123.456.789-09', bank: '237 · Bradesco', branch: '' });
    expect(form.edit).toEqual({ document: '12345678909', bank_code: '237', branch: null });
    expect(form.changed).toEqual(['document', 'bank', 'branch']);
    // A bank known only by its ISPB can be removed too.
    expect(identityForm({ ...BANK, bank_code: null }, { bank: '' }).edit).toEqual({ bank_code: null });
  });

  test('text that cannot be read is an error on its field, and is not sent', () => {
    const form = identityForm(EMPTY, { document: '123', bank: 'Itaú', branch: '123456', accountNumber: '341/0001/1', holderName: 'Ana' });
    expect(Object.keys(form.errors).sort()).toEqual(['accountNumber', 'bank', 'branch', 'document']);
    expect(form.errors.document).toBe('A CPF has 11 digits and a CNPJ has 14.');
    expect(form.edit).toEqual({ holder_name: 'Ana' });
    // An edited label is not the bank it used to name.
    expect(identityForm(EMPTY, { bank: '341 · Itaúx' }).errors.bank).toBeDefined();
  });
});

test('settledDraft: readable text becomes what will be saved, the rest stays as typed', () => {
  expect(settledDraft('document', '12345678909')).toBe('123.456.789-09');
  expect(settledDraft('bank', '1')).toBe('001 · Banco do Brasil');
  expect(settledDraft('branch', '1234-5')).toBe('1234');
  expect(settledDraft('branch', '123456')).toBe('123456');
  expect(settledDraft('holderName', '  ')).toBe('');
});

test('bankOptions: common banks first, all of them once something is typed, found without accents', () => {
  expect(bankOptions('')[0]?.label).toBe('Nubank');
  expect(bankOptions('').length).toBeLessThan(60);
  const typed = bankOptions('itau');
  expect(typed.length).toBeGreaterThan(400);
  expect(typed.filter((o) => o.searchText?.toLowerCase().includes('itau'))[0]?.key).toBe('341');
});

describe('sourceNote', () => {
  test('bank value, correction, and what the user already corrected', () => {
    expect(sourceNote('branch', BANK, false)).toBe('From the bank');
    expect(sourceNote('branch', BANK, true)).toBe('Replaces what the bank sent');
    expect(sourceNote('branch', { ...BANK, branch_source: 'user' }, false)).toBe('Typed by you');
    setLocale('pt-BR');
    expect(sourceNote('branch', BANK, false)).toBe('Informado pelo banco');
  });

  test('an account typed entirely by hand carries no notes', () => {
    expect(sourceNote('branch', { ...EMPTY, branch: '0001', branch_source: 'user' }, false)).toBeNull();
    expect(sourceNote('branch', EMPTY, false)).toBeNull();
  });
});
