import { describe, expect, it } from 'bun:test';

import {
  fieldRuleHolds,
  fieldRuleText,
  NO_BANK_FIELDS,
  parseFieldRule,
  punctuateDocument,
  readConditions,
  type BankFields,
  type FieldConditions,
} from './field-rule';

const row = (fields: Partial<BankFields>): BankFields => ({ ...NO_BANK_FIELDS, ...fields });
const holds = (raw: FieldConditions, fields: Partial<BankFields>): boolean => {
  const read = readConditions(raw);
  if (!read.ok) throw new Error(`refused: ${JSON.stringify(read.problem)}`);
  return fieldRuleHolds(read.conditions, row(fields));
};
const problem = (raw: FieldConditions) => {
  const read = readConditions(raw);
  return read.ok ? null : read.problem;
};

describe('the stored text', () => {
  it('is one text for one rule, however it was typed', () => {
    const a = readConditions({ direction: 'payer', document: '11.222.333/0001-81' });
    const b = parseFieldRule('{ "document": "11222333000181", "direction": "payer" }');
    expect(a.ok && fieldRuleText(a.conditions)).toBe('{"document":"11222333000181","direction":"payer"}');
    expect(b.ok && fieldRuleText(b.conditions)).toBe('{"document":"11222333000181","direction":"payer"}');
  });

  it('refuses what is not a set of known fields with text values', () => {
    for (const text of ['', 'x', '[]', 'null', '"a"', '{"document":123}', '{"other":"x"}', '{"__proto__":"x"}', `{"name":"${'x'.repeat(500)}"}`]) {
      expect(parseFieldRule(text)).toEqual({ ok: false, problem: { code: 'unreadable' } });
    }
  });

  it('needs a field that says who or what', () => {
    expect(problem({})).toEqual({ code: 'empty' });
    expect(problem({ direction: 'payer', source: 'bank' })).toEqual({ code: 'empty' });
  });

  it('refuses a value the field cannot have', () => {
    expect(problem({ document: '123' })).toEqual({ code: 'value', field: 'document' });
    expect(problem({ bank: 'Nubank' })).toEqual({ code: 'value', field: 'bank' });
    expect(problem({ name: '  ' })).toEqual({ code: 'value', field: 'name' });
    expect(problem({ name: 'Ana', direction: 'both' })).toEqual({ code: 'value', field: 'direction' });
  });
});

describe('fields', () => {
  it('compares a document in any spelling, and never a CPF with a CNPJ', () => {
    expect(holds({ document: '11.222.333/0001-81' }, { document: '11222333000181', document_type: 'cnpj' })).toBe(true);
    expect(holds({ document: '11.222.333/0001-81' }, { document: '11222333000262', document_type: 'cnpj' })).toBe(false);
    expect(holds({ document: '529.982.247-25' }, { document: '11222333000181', document_type: 'cnpj' })).toBe(false);
  });

  it('knows a bank by its code or its ISPB', () => {
    expect(holds({ bank: '260' }, { bank_code: '260' })).toBe(true);
    expect(holds({ bank: '260' }, { ispb: '18236120' })).toBe(true);
    expect(holds({ bank: '18236120' }, { bank_code: '260' })).toBe(true);
    expect(holds({ bank: '341' }, { bank_code: '260' })).toBe(false);
  });

  it('compares account numbers without leading zeros or the hyphen; a missing check digit proves nothing', () => {
    expect(holds({ account_number: '0010946-6' }, { account_number: '109466' })).toBe(true);
    expect(holds({ account_number: '10946' }, { account_number: '10946-6' })).toBe(false);
  });

  it('compares names and the bank\'s own words whole, ignoring case and extra spaces', () => {
    expect(holds({ name: ' ana  souza ' }, { name: 'ANA SOUZA' })).toBe(true);
    expect(holds({ name: 'ana' }, { name: 'ANA SOUZA' })).toBe(false);
    expect(holds({ category: 'transfer - pix' }, { category: 'Transfer - PIX' })).toBe(true);
    expect(holds({ merchant_document: '11222333000181' }, { merchant_document: '11.222.333/0001-81' })).toBe(true);
  });

  it('needs every condition', () => {
    const fields = { document: '11222333000181', document_type: 'cnpj', direction: 'payer', source: 'bank' } as const;
    expect(holds({ document: '11222333000181', direction: 'payer', source: 'bank' }, fields)).toBe(true);
    expect(holds({ document: '11222333000181', direction: 'receiver' }, fields)).toBe(false);
    expect(holds({ document: '11222333000181', branch: '0001' }, fields)).toBe(false);
  });

  it('never holds for a field the bank did not send', () => {
    expect(fieldRuleHolds({ name: 'ana' }, null)).toBe(false);
    for (const rule of [{ document: '52998224725' }, { bank: '260' }, { branch: '0001' }, { account_number: '1234' }, { name: 'ana' }, { category: 'x' }, { merchant_document: '52998224725' }]) {
      expect(holds(rule, {})).toBe(false);
    }
  });
});

describe('hidden positions', () => {
  const cpf = (document: string) => ({ document, document_type: 'cpf' }) as const;

  it('a document needs 6 positions visible in both, all equal', () => {
    expect(holds({ document: '529.982.247-25' }, cpf('***982247**'))).toBe(true);
    expect(holds({ document: '***.982.247-**' }, cpf('52998224725'))).toBe(true);
    expect(holds({ document: '529.982.247-25' }, cpf('***982248**'))).toBe(false);
    // 3 visible: one person in a thousand fits.
    expect(holds({ document: '529.982.247-25' }, cpf('********725'))).toBe(false);
    // 6 visible each, 3 of them in both.
    expect(holds({ document: '529982*****' }, cpf('***982247**'))).toBe(false);
  });

  it('an account number needs 4', () => {
    expect(holds({ account_number: '57930417' }, { account_number: '****0417' })).toBe(true);
    expect(holds({ account_number: '57930417', branch: '0001' }, { account_number: '*****417', branch: '0001' })).toBe(false);
  });

  it('or 3 in the very same masked text, next to a branch or a document', () => {
    const fields = { account_number: '*****417', branch: '0001' };
    expect(holds({ account_number: '*****417', branch: '0001' }, fields)).toBe(true);
    expect(holds({ account_number: '*****417', branch: '0001' }, { ...fields, account_number: '57930417' })).toBe(false);
    expect(holds({ account_number: '*****417', branch: '0001' }, { ...fields, account_number: '****417' })).toBe(false);
  });

  it('a company is identified by the first 8 positions only: its branch part is nearly always 0001', () => {
    const cnpj = (document: string) => ({ document, document_type: 'cnpj' }) as const;
    expect(problem({ document: '**.***.***/0001-27' })).toEqual({ code: 'hidden', field: 'document' });
    expect(holds({ document: '54.066.665/0001-27' }, cnpj('********000127'))).toBe(false);
    expect(holds({ document: '54.066.665/0001-27' }, cnpj('**066665****27'))).toBe(true);
    expect(holds({ document: '**.066.665/****-**' }, cnpj('54066665000127'))).toBe(true);
    expect(problem({ merchant_document: '**.*66.665/0001-27' })).toEqual({ code: 'hidden', field: 'merchant_document' });
  });

  // What the banks and statement files really send. `…` is a character a file cut out, stored as a hidden position.
  it.each([
    ['***.***.**8-44', '***.***.**8-44'],
    ['123.***.***-44', '123.***.***-44'],
    ['***.***.**…-44', '***.***.***-44'],
  ])('%s says too little alone, and is enough in the same text with a name, or a branch and account', (_sent, document) => {
    const stored = document.replace(/[.-]/g, '');
    const fields = { ...cpf(stored), name: 'Caio Reis', branch: '0001', account_number: '*****417' };
    expect(problem({ document })).toEqual({ code: 'hidden', field: 'document' });
    expect(problem({ document, direction: 'payer', bank: '260', branch: '0001' })).toEqual({ code: 'hidden', field: 'document' });
    expect(holds({ document, name: 'caio reis' }, fields)).toBe(true);
    expect(holds({ document, branch: '0001', account_number: '*****417' }, fields)).toBe(true);
    // The other conditions still have to hold, and another mask of the person proves nothing.
    expect(holds({ document, name: 'caio reis' }, { ...fields, name: 'Caio Lima' })).toBe(false);
    expect(holds({ document, name: 'caio reis' }, { ...fields, document: '***456*****' })).toBe(false);
    expect(holds({ document, name: 'caio reis' }, { ...fields, document: '12345678844' })).toBe(false);
  });
  it.each(['***.456.789-**', '123.456.***-**'])('%s is enough alone', (document) => {
    expect(problem({ document })).toBeNull();
    expect(holds({ document }, cpf(document.replace(/[.-]/g, '')))).toBe(true);
  });
  it('a masked merchant document asks for the merchant name', () => {
    const merchant_document = '**.***.***/0001-27';
    const fields = { merchant_document: '********000127', merchant_name: 'Mercado Azul', name: 'Ana' };
    expect(problem({ merchant_document, name: 'Ana' })).toEqual({ code: 'hidden', field: 'merchant_document' });
    expect(holds({ merchant_document, merchant_name: 'Mercado Azul' }, fields)).toBe(true);
  });

  it('or any in the very same masked text, next to the name', () => {
    const fields = { account_number: '*****1-7', branch: '0001', name: 'Caio Reis' };
    const asked = { account_number: '*****1-7', branch: '0001' };
    expect(problem(asked)).toEqual({ code: 'hidden', field: 'account_number' });
    expect(holds({ ...asked, name: 'Caio Reis' }, fields)).toBe(true);
    expect(holds({ ...asked, name: 'Caio Reis' }, { ...fields, account_number: '9871-7' })).toBe(false);
    expect(holds({ ...asked, name: 'Caio Reis' }, { ...fields, name: 'Caio Lima' })).toBe(false);
  });

  it('refuses a rule that could never fire', () => {
    expect(problem({ document: '***.***.**7-25' })).toEqual({ code: 'hidden', field: 'document' });
    expect(problem({ merchant_document: '**.***.***/***1-81' })).toEqual({ code: 'hidden', field: 'merchant_document' });
    expect(problem({ branch: '**01' })).toEqual({ code: 'hidden', field: 'branch' });
    expect(problem({ account_number: '*****417' })).toEqual({ code: 'hidden', field: 'account_number' });
    expect(problem({ account_number: '******17', branch: '0001' })).toEqual({ code: 'hidden', field: 'account_number' });
  });
});

it('writes a document the way people read it', () => {
  expect(punctuateDocument('52998224725')).toBe('529.982.247-25');
  expect(punctuateDocument('***********181')).toBe('**.***.***/***1-81');
});
