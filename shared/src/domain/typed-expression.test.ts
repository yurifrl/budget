import { describe, expect, it } from 'bun:test';

import { typedExpression, typedExpressionHolds, type KeptRecord, type KeptSide } from './typed-expression';

const side = (more: Partial<KeptSide> = {}): KeptSide => ({ name: null, documentNumber: { value: null }, branchNumber: null, accountNumber: null, routingNumber: null, routingNumberISPB: null, ...more });
const NOTHING: KeptRecord = {
  description: null, category: null, operationType: null, merchant: { name: null, cnpj: null }, counterparty: null,
  paymentData: { paymentMethod: null, payer: null, receiver: null },
};
const receiver = (more: Partial<KeptSide>): KeptRecord => ({ ...NOTHING, paymentData: { paymentMethod: 'PIX', payer: null, receiver: side(more) } });
const holds = (condition: string, kept: KeptRecord): boolean => {
  const typed = typedExpression(condition);
  if (!typed.ok) throw new Error(typed.reason);
  return typedExpressionHolds(typed.expr, kept);
};
const DOCUMENT = '.paymentData.receiver.documentNumber.value';
const ACCOUNT = '.paymentData.receiver.accountNumber';

describe('an expression over the typed columns', () => {
  it('a value holds for its own spelling only: hidden digits, punctuation, zeros, a dash, a bank by its code', () => {
    const asked: [Partial<KeptSide>, string, string[]][] = [
      [{ documentNumber: { value: '***.431.777-**' } }, 'documentNumber.value', ['987.431.777-10', '***431777**']],
      [{ documentNumber: { value: '2345678909' } }, 'documentNumber.value', ['02345678909', '023.456.789-09']],
      [{ accountNumber: '0123-4' }, 'accountNumber', ['123-4', '01234']],
      [{ branchNumber: '1' }, 'branchNumber', ['0001']],
      [{ routingNumber: '18236120' }, 'routingNumber', ['260']],
    ];
    for (const [sent, path, others] of asked) {
      const value = path.split('.').reduce<unknown>((at, key) => (at as Record<string, unknown>)[key], sent) as string;
      expect(holds(`.paymentData.receiver.${path} == "${value}"`, receiver(sent))).toBe(true);
      for (const other of others) expect([other, holds(`.paymentData.receiver.${path} == "${other}"`, receiver(sent))]).toEqual([other, false]);
    }
  });

  it('any test on a number is answered, as on a text', () => {
    const kept = receiver({ documentNumber: { value: '***.431.777-**' } });
    expect([`(${DOCUMENT} | contains("431.777"))`, `${DOCUMENT} != null`, `${ACCOUNT} == null`, `${DOCUMENT} == ${ACCOUNT}`].map((c) => holds(c, kept))).toEqual([true, true, true, false]);
  });

  it('texts are as sent: case, spaces and any test on them', () => {
    const kept = { ...receiver({ name: 'Maria  Silva' }), category: 'Food', description: 'PIX Agência: 0001 / Conta: 777-1' };
    expect(['.category == "Food"', '.category == "FOOD"', '.paymentData.receiver.name == "Maria Silva"', '.paymentData.receiver.name | test("^maria"; "i")'].map((c) => holds(c, kept))).toEqual([true, false, false, true]);
    expect(holds('(.description | contains("Conta: 777")) and (.category == "Bar" or (.category | startswith("Fo"))) and not(.operationType == "PIX")', kept)).toBe(true);
  });

  it('each side is read in its role, whoever we are, and the other one is not', () => {
    const own = { ...receiver({ name: 'Me' }) };
    expect([holds('.paymentData.receiver.name == "Me"', own), holds('.paymentData.payer.name == "Me"', own), holds('.counterparty.name == "Me"', own)]).toEqual([true, false, false]);
  });

  it('a file names its party as its parser wrote it', () => {
    const file: KeptRecord = { ...NOTHING, counterparty: { name: 'Ana Dias', document: '***.444.777-**', agency: '0001', account: '777-1' } };
    expect(holds('.counterparty.name == "Ana Dias  Agência: 0001"', file)).toBe(false);
    expect(holds('.counterparty.document == "***.444.777-**" and .counterparty.agency == "0001" and .counterparty.account == "777-1"', file)).toBe(true);
    expect(holds('.counterparty.account == "7771"', file)).toBe(false);
  });

  it('a field rule spelled as an expression holds for nothing', () => {
    expect(holds('.bank_data.document == "11222333000181"', receiver({ documentNumber: { value: '11222333000181' } }))).toBe(false);
    expect(typedExpressionHolds({ kind: 'literal', value: true }, null)).toBe(false);
  });

  it.each([
    ['.descriptionRaw == "x"', 'field_not_kept'],
    ['.paymentData.payer == null', 'field_not_kept'],
    [`${ACCOUNT} == 1234`, 'not_a_comparison'],
    ['.category == " "', 'value_unreadable'],
    ['.category | .x == "1"', 'field_not_kept'],
    ['length', 'not_a_comparison'],
    ['.a ==', 'not_a_comparison'],
  ])('the columns cannot answer %s', (condition, reason) => {
    expect(typedExpression(condition)).toEqual({ ok: false, reason: reason as never });
  });
});
