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
  it('a value with hidden digits holds for the same hidden positions only, a whole one for a whole one', () => {
    const [masked, whole] = [receiver({ documentNumber: { value: '***431777**' } }), receiver({ documentNumber: { value: '98743177710' } })];
    expect([holds(`${DOCUMENT} == "***.431.777-**"`, masked), holds(`${DOCUMENT} == "***.431.777-**"`, whole)]).toEqual([true, false]);
    expect([holds(`${DOCUMENT} == "987.431.777-10"`, masked), holds(`${DOCUMENT} == "987.431.777-10"`, whole)]).toEqual([false, true]);
  });

  it('an account number keeps its dash; a branch and a bank have one form', () => {
    expect([holds(`${ACCOUNT} == "0123-4"`, receiver({ accountNumber: '123-4' })), holds(`${ACCOUNT} == "0123-4"`, receiver({ accountNumber: '1234' }))]).toEqual([true, false]);
    expect(holds('.paymentData.receiver.branchNumber == "1"', receiver({ branchNumber: '0001' }))).toBe(true);
    expect(holds('.paymentData.receiver.routingNumber == "77"', receiver({ routingNumber: '077' }))).toBe(true);
    expect(holds('.paymentData.receiver.routingNumber == "18236120"', receiver({ routingNumber: '260', routingNumberISPB: '18236120' }))).toBe(true);
  });

  it('a plain document that lost its zeros is read by either type', () => {
    expect(holds(`${DOCUMENT} == "2345678909"`, receiver({ documentNumber: { value: '02345678909' } }))).toBe(true);
    expect(holds(`${DOCUMENT} == "2345678909"`, receiver({ documentNumber: { value: '00002345678909' } }))).toBe(true);
    expect(holds(`${DOCUMENT} != "2345678909"`, receiver({ documentNumber: { value: '02345678909' } }))).toBe(false);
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

  it('a file names its party as the importer reads it', () => {
    const file: KeptRecord = { ...NOTHING, counterparty: { name: 'Ana Dias', document: '***444777**', agency: '0001', account: '777-1' } };
    expect(holds('.counterparty.name == "Ana Dias  Agência: 0001"', file)).toBe(true);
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
    [`${DOCUMENT} | contains("431")`, 'not_a_comparison'],
    [`${DOCUMENT} < "5"`, 'not_a_comparison'],
    [`${DOCUMENT} == null`, 'not_a_comparison'],
    [`${DOCUMENT} == "not a document"`, 'value_unreadable'],
    ['.category == " "', 'value_unreadable'],
    ['.category | .x == "1"', 'field_not_kept'],
    ['length', 'not_a_comparison'],
    ['.a ==', 'not_a_comparison'],
  ])('the columns cannot answer %s', (condition, reason) => {
    expect(typedExpression(condition)).toEqual({ ok: false, reason: reason as never });
  });
});
