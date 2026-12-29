import { afterEach, describe, expect, test } from 'bun:test';

import type { AccountIdentity } from '@/budget/data/api';
import { setLocale } from '@shared/i18n';
import { bankAction, bankOptions, identityForm, savedText, settledDraft, sourceNote } from './identity.logic';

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

test('bankOptions: common banks first, a short list once something is typed, found without accents', () => {
  expect(bankOptions('')[0]?.label).toBe('Nubank');
  expect(bankOptions('').length).toBeLessThan(60);
  expect(bankOptions('itau')[0]?.key).toBe('341');
  expect(bankOptions('341 · Itaú').map((o) => o.key)).toEqual(['341']);
  // One letter fits most of the 460 banks; a phone would draw them all.
  expect(bankOptions('a')).toHaveLength(50);
});

test('a complete CPF or CNPJ with a wrong digit is an error of its own; a masked one is not', () => {
  for (const document of ['123.456.789-00', '111.111.111-11', '12.345.678/0001-96']) {
    expect(identityForm(EMPTY, { document }).errors.document).toBe('One of the digits is wrong. Check the number.');
  }
  expect(identityForm(EMPTY, { document: '***.456.789-**' }).errors).toEqual({});
});

describe('the bank\'s value', () => {
  const corrected: AccountIdentity = { ...BANK, branch: '9999', branch_source: 'user', document: null, document_type: null, document_source: 'user' };

  test('a user field of a linked account can be handed back; the draft null sends only that', () => {
    expect(bankAction('branch', corrected, undefined, true)).toBe('release');
    expect(bankAction('document', corrected, undefined, true)).toBe('release');
    // No bank would fill it: handing back would only lose the value.
    expect(bankAction('branch', corrected, undefined, false)).toBeNull();
    expect(bankAction('branch', corrected, null, true)).toBeNull();
    const form = identityForm(corrected, { branch: null, document: null, holderName: 'Ana' });
    expect(form).toEqual({ errors: {}, changed: ['holderName', 'document', 'branch'], edit: { holder_name: 'Ana', use_bank: ['document', 'branch'] } });
    expect(sourceNote('branch', corrected, null, true)).toBe('The bank fills this on the next sync');
  });

  test('an unsaved correction of a bank value is only dropped', () => {
    expect(bankAction('branch', BANK, undefined, true)).toBeNull();
    expect(bankAction('branch', BANK, '9999', true)).toBe('undo');
    expect(bankAction('branch', BANK, '0001', true)).toBeNull();
    expect(bankAction('branch', BANK, '123456', false)).toBe('undo');
  });
});

describe('sourceNote', () => {
  test('bank value, correction, what the user typed and what they removed', () => {
    expect(sourceNote('branch', BANK, undefined, true)).toBe('From the bank');
    expect(sourceNote('branch', BANK, '9999', true)).toBe('Replaces what the bank sent');
    const typed: AccountIdentity = { ...BANK, branch_source: 'user' };
    expect(sourceNote('branch', typed, undefined, true)).toBe('Typed by you');
    expect(sourceNote('branch', { ...typed, branch: null }, undefined, true)).toBe('Removed by you');
    setLocale('pt-BR');
    expect(sourceNote('branch', BANK, undefined, true)).toBe('Informado pelo banco');
  });

  test('an account typed entirely by hand carries no notes, until it is linked', () => {
    const typed: AccountIdentity = { ...EMPTY, branch: '0001', branch_source: 'user' };
    expect(sourceNote('branch', typed, undefined, false)).toBeNull();
    expect(sourceNote('branch', EMPTY, undefined, true)).toBeNull();
    expect(sourceNote('branch', typed, undefined, true)).toBe('Typed by you');
  });
});
