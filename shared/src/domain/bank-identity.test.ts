import { describe, expect, test } from 'bun:test';

import {
  compareIdentity,
  normalizeAccountNumber,
  normalizeBankCode,
  normalizeBranch,
  normalizeDocument,
  normalizeHolderName,
  normalizeIspb,
  type ComparableIdentity,
} from './bank-identity';

/** Raw values as a source sends them, normalized the way every writer does. */
function identity(raw: { document?: string; bank?: string; ispb?: string; branch?: string; account?: string }): ComparableIdentity {
  const doc = normalizeDocument(raw.document);
  return {
    document: doc?.document ?? null,
    documentType: doc?.documentType ?? null,
    bankCode: normalizeBankCode(raw.bank),
    ispb: normalizeIspb(raw.ispb),
    branch: normalizeBranch(raw.branch),
    accountNumber: normalizeAccountNumber(raw.account),
  };
}

const CPF = '123.456.788-44';
const CNPJ = '12.345.678/0001-27';

describe('normalizers', () => {
  test.each([
    ['123.456.788-44', '12345678844', 'cpf'],
    ['12345678844', '12345678844', 'cpf'],
    ['***.***.**8-44', '********844', 'cpf'],
    ['123.***.***-44', '123******44', 'cpf'],
    ['12.345.678/0001-27', '12345678000127', 'cnpj'],
    ['**.***.***/***1-27', '***********127', 'cnpj'],
    ['12.abc.345/01de-35', '12ABC34501DE35', 'cnpj'],
  ] as const)('document %s', (raw, document, documentType) => {
    expect(normalizeDocument(raw)).toEqual({ document, documentType });
  });

  test('a labelled number gets its leading zeros back', () => {
    expect(normalizeDocument(1234567890, 'CPF')).toEqual({ document: '01234567890', documentType: 'cpf' });
    expect(normalizeDocument('45678000127', 'CNPJ')).toEqual({ document: '00045678000127', documentType: 'cnpj' });
    expect(normalizeDocument('1234567890')).toBeNull();
  });

  test.each([null, undefined, '', '***.***.***-**', '000.000.000-00', '1234', 'isento'])('document %p is not sent', (raw) => {
    expect(normalizeDocument(raw)).toBeNull();
  });

  test.each([
    ['341', '341'], ['1', '001'], ['0341', '341'], ['60701190', null], ['***', null], ['000', null], [null, null],
  ] as const)('bank code %p -> %p', (raw, stored) => {
    expect(normalizeBankCode(raw)).toBe(stored);
  });

  test.each([
    ['60701190', '60701190'], ['416968', '00416968'], ['00000000', '00000000'], ['', null], ['607011901', null],
  ] as const)('ispb %p -> %p', (raw, stored) => {
    expect(normalizeIspb(raw)).toBe(stored);
  });

  test.each([
    ['0001', '0001'], ['1', '0001'], ['00001', '0001'], ['9395', '9395'], ['1234-5', '1234'], ['1234-X', '1234'],
    ['12345', '1234'], ['**95', '**95'], ['0000', null], ['****', null], ['123456', null], ['', null],
  ] as const)('branch %p -> %p', (raw, stored) => {
    expect(normalizeBranch(raw)).toBe(stored);
  });

  test.each([
    ['00109466', '109466'], ['10946-6', '109466'], ['0010.946-6', '109466'], ['*****1-7', '*****17'], ['*****417', '*****417'],
    ['12345-x', '12345X'], ['0', null], ['******', null], ['341/0001/10946-6', null], ['', null],
  ] as const)('account %p -> %p', (raw, stored) => {
    expect(normalizeAccountNumber(raw)).toBe(stored);
  });

  test('normalizing a stored value changes nothing', () => {
    for (const v of ['109466', '*****17', '12345X']) expect(normalizeAccountNumber(v)).toBe(v);
    for (const v of ['0001', '**95', '0*01']) expect(normalizeBranch(v)).toBe(v);
    for (const v of ['********844', '***********127']) expect(normalizeDocument(v)?.document).toBe(v);
  });

  test('holder name', () => {
    expect(normalizeHolderName('  Maria   da Silva ')).toBe('Maria da Silva');
    expect(normalizeHolderName('  ')).toBeNull();
  });
});

describe('compareIdentity: one field', () => {
  test.each([
    [CPF, '***.***.**8-44', 'match'],
    [CPF, '123.***.***-44', 'match'],
    ['***.***.**8-44', '123.***.***-44', 'match'],
    [CPF, '***.***.**9-44', 'conflict'],
    [CPF, '124.***.***-44', 'conflict'],
    [CNPJ, '**.***.***/***1-27', 'match'],
    [CNPJ, '**.***.***/***2-27', 'conflict'],
    // A person against a company, even when the visible digits agree.
    ['***.***.**1-27', CNPJ, 'conflict'],
    // No position visible in both: nothing was compared.
    ['123.***.***-**', '***.***.**8-44', 'not_sent'],
    [CPF, undefined, 'not_sent'],
  ] as const)('document %p / %p: %s', (a, b, result) => {
    expect(compareIdentity(identity({ document: a }), identity({ document: b })).fields.document).toBe(result);
    expect(compareIdentity(identity({ document: b }), identity({ document: a })).fields.document).toBe(result);
  });

  test.each([
    ['00109466', '10946-6', 'match'],
    ['*****1-7', '1234517', 'match'],
    ['*****1-7', '12345-17', 'match'],
    ['*****1-7', '00000017', 'match'],
    ['*****417', '109417', 'match'],
    ['*****417', '0010941-7', 'match'],
    ['*****1-7', '1234527', 'conflict'],
    ['*****417', '109418', 'conflict'],
    ['109466', '109467', 'conflict'],
    // Longer than the masked value has positions.
    ['*****1-7', '12345617', 'conflict'],
    ['109466', '9466', 'conflict'],
    ['12345-X', '12345-0', 'conflict'],
    ['109466', undefined, 'not_sent'],
  ] as const)('account %p / %p: %s', (a, b, result) => {
    expect(compareIdentity(identity({ account: a }), identity({ account: b })).fields.accountNumber).toBe(result);
    expect(compareIdentity(identity({ account: b }), identity({ account: a })).fields.accountNumber).toBe(result);
  });

  test.each([
    ['0001', '1', 'match'],
    ['1234-5', '1234', 'match'],
    ['0001', '0002', 'conflict'],
    ['0001', undefined, 'not_sent'],
  ] as const)('branch %p / %p: %s', (a, b, result) => {
    expect(compareIdentity(identity({ branch: a }), identity({ branch: b })).fields.branch).toBe(result);
  });
});

describe('compareIdentity: kind', () => {
  const account = identity({ document: CPF, bank: '341', ispb: '60701190', branch: '9395', account: '10946-6' });

  test('full: branch and account number, the rest not sent', () => {
    expect(compareIdentity(identity({ branch: '9395', account: '00109466' }), account)).toEqual({
      kind: 'full',
      fields: { document: 'not_sent', bankCode: 'not_sent', ispb: 'not_sent', branch: 'match', accountNumber: 'match' },
    });
  });

  test('full through masked values', () => {
    expect(compareIdentity(identity({ document: '***.***.**8-44', branch: '9395', account: '***466' }), account).kind).toBe('full');
  });

  test('weak: bank code and document, branch and account not sent', () => {
    expect(compareIdentity(identity({ document: '***.***.**8-44', bank: '341' }), account)).toEqual({
      kind: 'weak',
      fields: { document: 'match', bankCode: 'match', ispb: 'not_sent', branch: 'not_sent', accountNumber: 'not_sent' },
    });
  });

  test('weak: one of branch and account sent and matching does not make it full', () => {
    expect(compareIdentity(identity({ document: CPF, bank: '341', branch: '9395' }), account).kind).toBe('weak');
  });

  test.each([
    ['another account of the same person', { document: CPF, bank: '341', branch: '9395', account: '55555-5' }],
    ['another person on the same branch and account', { document: '999.***.***-44', branch: '9395', account: '10946-6' }],
    ['another bank', { document: CPF, bank: '260', branch: '9395', account: '10946-6' }],
    ['another ispb', { document: CPF, bank: '341', ispb: '18236120' }],
    ['document only', { document: CPF }],
    ['bank only', { bank: '341' }],
    ['document and ispb, no bank code', { document: CPF, ispb: '60701190' }],
    ['account only', { account: '10946-6' }],
    ['nothing', {}],
  ])('none: %s', (_case, party) => {
    expect(compareIdentity(identity(party), account).kind).toBe('none');
  });
});
