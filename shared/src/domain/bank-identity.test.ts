import { describe, expect, test } from 'bun:test';

import {
  compareIdentity,
  normalizeAccountNumber,
  normalizeBankCode,
  normalizeBranch,
  normalizeDocument,
  normalizeHolderName,
  normalizeIspb,
  withBothBankCodes,
  type ComparableIdentity,
} from './bank-identity';
import { bankCodeOfIspb, ispbOfBankCode } from './bank-codes';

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
    ['12.AXC.345/01DE-35', '12AXC34501DE35', 'cnpj'],
    ['XX.XXX.XXX/0001-27', '********000127', 'cnpj'],
    ['XXX.456.788-XX', '***456788**', 'cpf'],
    ['•••.•••.••8-44', '********844', 'cpf'],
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
    ['12345', '1234'], ['1234X', '1234'], ['00123-4', '0123'], ['**95', '**95'], ['XX95', '**95'],
    // Five positions that read two ways: 0001 + check digit 9, or 0019.
    ['00019', null], ['01234', null], ['*0001', null], ['0000', null], ['****', null], ['123456', null], ['', null],
  ] as const)('branch %p -> %p', (raw, stored) => {
    expect(normalizeBranch(raw)).toBe(stored);
  });

  test.each([
    // The hyphen stays: it proves which position is the check digit.
    ['00109466', '109466'], ['10946-6', '10946-6'], ['0010.946-6', '10946-6'], ['*****1-7', '*****1-7'], ['*****417', '*****417'],
    // A letter is always a check digit.
    ['12345-x', '12345-X'], ['12345X', '12345-X'], ['12345-P', '12345-P'], ['0000-7', '0-7'], ['000-0', null], ['12345-17', '1234517'],
    // Other mask characters.
    ['•••••1-7', '*****1-7'], ['XXXXX1-7', '*****1-7'], ['XXXXX-X', null], ['0', null], ['******', null], ['341/0001/10946-6', null], ['', null],
  ] as const)('account %p -> %p', (raw, stored) => {
    expect(normalizeAccountNumber(raw)).toBe(stored);
  });

  test('normalizing a stored value changes nothing', () => {
    for (const v of ['109466', '10946-6', '*****1-7', '12345-X', '0-7']) expect(normalizeAccountNumber(v)).toBe(v);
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
    // More positions than the mask has: the star count may not be the real length.
    ['*****1-7', '123456-17', 'not_sent'],
    ['*****1-7', '123456-27', 'conflict'],
    ['109466', '9466', 'conflict'],
    ['12345-X', '12345-0', 'conflict'],
    // One side may have left its check digit out: cannot tell.
    ['10946', '10946-6', 'not_sent'],
    ['10946', '109466', 'not_sent'],
    ['10947', '10946-6', 'conflict'],
    // Both name their check digit: no such doubt.
    ['1094-6', '10946-6', 'conflict'],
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

describe('compareIdentity: bank', () => {
  test.each([
    [{ bank: '341' }, { bank: '341' }, 'match'],
    [{ ispb: '60701190' }, { ispb: '60701190' }, 'match'],
    [{ ispb: '60701190' }, { bank: '341' }, 'match'],
    [{ ispb: '18236120' }, { bank: '077' }, 'conflict'],
    [{ bank: '260' }, { bank: '077' }, 'conflict'],
    [{ ispb: '18236120' }, { ispb: '00416968' }, 'conflict'],
    // Unknown pairing: the ISPB is not in the list.
    [{ ispb: '99999999' }, { bank: '341' }, 'not_sent'],
    // One side contradicts itself (a stale ISPB next to a corrected code): cannot tell.
    [{ bank: '260', ispb: '18236120' }, { bank: '260', ispb: '60701190' }, 'not_sent'],
    [{ bank: '341' }, {}, 'not_sent'],
  ] as const)('%j / %j: %s', (a, b, result) => {
    expect(compareIdentity(identity(a), identity(b)).fields.bank).toBe(result);
    expect(compareIdentity(identity(b), identity(a)).fields.bank).toBe(result);
  });

  test('the codes of the banks in use', () => {
    const pairs = { '341': '60701190', '260': '18236120', '301': '13370835', '380': '22896431', '348': '33264668', '077': '00416968', '001': '00000000' };
    for (const [code, ispb] of Object.entries(pairs)) {
      expect(ispbOfBankCode(code)).toBe(ispb);
      expect(bankCodeOfIspb(ispb)).toBe(code);
    }
    expect(ispbOfBankCode('999')).toBeNull();
    expect(bankCodeOfIspb('99999999')).toBeNull();
  });

  test('withBothBankCodes fills only the missing one', () => {
    expect(withBothBankCodes({ bankCode: '260', ispb: null })).toEqual({ bankCode: '260', ispb: '18236120' });
    expect(withBothBankCodes({ bankCode: null, ispb: '60701190' })).toEqual({ bankCode: '341', ispb: '60701190' });
    expect(withBothBankCodes({ bankCode: '999', ispb: null })).toEqual({ bankCode: '999', ispb: null });
    expect(withBothBankCodes({ bankCode: null, ispb: null })).toEqual({ bankCode: null, ispb: null });
  });
});

describe('compareIdentity: full needs evidence', () => {
  const kind = (a: Parameters<typeof identity>[0], b: Parameters<typeof identity>[0]) => compareIdentity(identity(a), identity(b)).kind;

  test('a masked account at another bank is none', () => {
    expect(kind({ ispb: '18236120', branch: '0001', account: '*****1-7' }, { bank: '077', branch: '0001', account: '1234517' })).toBe('none');
  });
  test('unknown bank: the account number must show at least 4 positions', () => {
    expect(kind({ branch: '0001', account: '*****1-7' }, { bank: '077', branch: '0001', account: '1234517' })).toBe('none');
    expect(kind({ branch: '0001', account: '***4517' }, { bank: '077', branch: '0001', account: '1234517' })).toBe('full');
    expect(kind({ branch: '0001', account: '57930417' }, { bank: '301', branch: '0001', account: '5793041-7' })).toBe('full');
  });
  test('known bank: two visible positions are enough, one is not', () => {
    expect(kind({ bank: '077', branch: '0001', account: '*****1-7' }, { bank: '077', branch: '0001', account: '1234517' })).toBe('full');
    expect(kind({ bank: '077', branch: '***1', account: '******7' }, { bank: '077', branch: '0001', account: '1234517' })).toBe('none');
  });
  test('too little for full can still be weak', () => {
    expect(kind({ document: CPF, bank: '077', branch: '0001', account: '******7' }, { document: CPF, bank: '077', branch: '0001', account: '1234517' })).toBe('weak');
  });
  test('an account sent without its check digit is never full, but does not veto weak', () => {
    expect(kind({ branch: '9395', account: '10946' }, { bank: '341', branch: '9395', account: '10946-6' })).toBe('none');
    expect(kind({ document: CPF, bank: '341', branch: '9395', account: '10946' }, { document: CPF, bank: '341', branch: '9395', account: '10946-6' })).toBe('weak');
  });
});

describe('compareIdentity: partial', () => {
  // The real Contabilizei row: document `***.***.**…-44`, `Agência: 0001`, `Conta: *****417`, no bank.
  const row = { document: '***.***.***-44', branch: '0001', account: '*****417' };
  const nubank = { document: CPF, bank: '260', branch: '0001', account: '5793041-7' };
  const kind = (party: Parameters<typeof identity>[0], account: Parameters<typeof identity>[0] = nubank) =>
    compareIdentity(identity(party), identity(account)).kind;

  test('document, branch and three visible account positions match, bank not sent', () => {
    expect(compareIdentity(identity(row), identity(nubank))).toEqual({
      kind: 'partial',
      fields: { document: 'match', bank: 'not_sent', branch: 'match', accountNumber: 'match' },
    });
  });
  test('two visible positions, or any of the three missing, is none', () => {
    expect(kind({ ...row, account: '******17' })).toBe('none');
    expect(kind({ ...row, document: undefined })).toBe('none');
    expect(kind({ ...row, branch: undefined })).toBe('none');
    expect(kind({ ...row, account: undefined })).toBe('none');
  });
  test('any conflict is none', () => {
    expect(kind({ ...row, document: '***.***.***-45' })).toBe('none');
    expect(kind({ ...row, branch: '0002' })).toBe('none');
    expect(kind({ ...row, account: '*****418' })).toBe('none');
    expect(kind({ ...row, bank: '077' })).toBe('none');
  });
  test('a stronger kind wins: the bank sent makes it full, four positions too', () => {
    expect(kind({ ...row, bank: '260' })).toBe('full');
    expect(kind({ ...row, account: '****0417' })).toBe('full');
  });
});

describe('compareIdentity: kind', () => {
  const account = identity({ document: CPF, bank: '341', ispb: '60701190', branch: '9395', account: '10946-6' });

  test('full: branch and account number, the rest not sent', () => {
    expect(compareIdentity(identity({ branch: '9395', account: '00109466' }), account)).toEqual({
      kind: 'full',
      fields: { document: 'not_sent', bank: 'not_sent', branch: 'match', accountNumber: 'match' },
    });
  });

  test('full through masked values', () => {
    expect(compareIdentity(identity({ document: '***.***.**8-44', bank: '341', branch: '9395', account: '***46-6' }), account).kind).toBe('full');
  });

  test('weak: bank code and document, branch and account not sent', () => {
    expect(compareIdentity(identity({ document: '***.***.**8-44', bank: '341' }), account)).toEqual({
      kind: 'weak',
      fields: { document: 'match', bank: 'match', branch: 'not_sent', accountNumber: 'not_sent' },
    });
  });

  test('weak: one of branch and account sent and matching does not make it full', () => {
    expect(compareIdentity(identity({ document: CPF, bank: '341', branch: '9395' }), account).kind).toBe('weak');
  });

  test('weak: the ISPB is as good as the bank code', () => {
    expect(compareIdentity(identity({ document: CPF, ispb: '60701190' }), account).kind).toBe('weak');
    expect(compareIdentity(identity({ document: CPF, ispb: '60701190' }), identity({ document: CPF, bank: '341' })).kind).toBe('weak');
  });

  test.each([
    ['another account of the same person', { document: CPF, bank: '341', branch: '9395', account: '55555-5' }],
    ['another person on the same branch and account', { document: '999.***.***-44', branch: '9395', account: '10946-6' }],
    ['another bank', { document: CPF, bank: '260', branch: '9395', account: '10946-6' }],
    ['another ispb', { document: CPF, bank: '341', ispb: '18236120' }],
    ['document only', { document: CPF }],
    ['bank only', { bank: '341' }],
    ['account only', { account: '10946-6' }],
    ['nothing', {}],
  ])('none: %s', (_case, party) => {
    expect(compareIdentity(identity(party), account).kind).toBe('none');
  });
});
