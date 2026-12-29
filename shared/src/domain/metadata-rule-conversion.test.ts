import { describe, expect, it } from 'bun:test';

import type { FieldConditions } from './field-rule';
import { convertMetadataCondition, fieldRuleExpression } from './metadata-rule-conversion';

const ok = (condition: string) => {
  const converted = convertMetadataCondition(condition);
  if (!converted.ok) throw new Error(converted.reason);
  return converted;
};
const reason = (condition: string) => {
  const converted = convertMetadataCondition(condition);
  return converted.ok ? null : converted.reason;
};

describe('convertMetadataCondition', () => {
  it('reads what the app wrote itself', () => {
    expect(ok('.paymentData.payer.branchNumber == "0001" and .paymentData.payer.accountNumber == "03113242-4"')).toEqual({
      ok: true,
      conditions: { branch: '0001', account_number: '3113242-4', direction: 'payer' },
      needsProof: null,
      source: 'bank',
      spelled: false,
    });
    expect(ok('.paymentData.receiver.documentNumber.value == "11.222.333/0001-81"').conditions).toEqual({ document: '11222333000181', direction: 'receiver' });
    expect(ok('.counterparty.agency == "0001" and .counterparty.account == "*****417"')).toMatchObject({
      conditions: { branch: '0001', account_number: '*****417' },
      source: 'file',
    });
    expect(ok('.counterparty.document == "529.982.247-25"')).toMatchObject({ conditions: { document: '52998224725' }, needsProof: null });
  });

  it('reads the fields people asked for, in either order and in brackets', () => {
    expect(ok('("PIX" == .paymentData["paymentMethod"]) and .category == "Transfers"').conditions).toEqual({ category: 'Transfers', payment_method: 'PIX' });
    expect(ok('.merchant.cnpj == "11222333000181" and .operationType == "CARTAO"').conditions).toEqual({
      operation_type: 'CARTAO',
      merchant_document: '11222333000181',
    });
  });

  it('wants proof for plain digits from a file, which may be a phone number', () => {
    expect(ok('.counterparty.document == "31987654321"').needsProof).toBe('maybe_phone');
    expect(ok('.paymentData.payer.documentNumber.value == "52998224725"').needsProof).toBeNull();
  });

  it('wants proof for an account read from the text', () => {
    expect(ok('.description | test("Agência: 0001 / Conta: 57930417")')).toMatchObject({
      conditions: { branch: '0001', account_number: '57930417' },
      needsProof: 'different_rows',
      source: null,
    });
  });

  it('refuses the rest, saying why', () => {
    expect(reason('.description | test("NETFLIX")')).toBe('not_a_comparison');
    expect(reason('.description | test("Conta: 0010.*")')).toBe('not_a_comparison');
    expect(reason('.category == "A" or .category == "B"')).toBe('not_a_comparison');
    expect(reason('.category != "A"')).toBe('not_a_comparison');
    expect(reason('.amount == 10')).toBe('not_a_comparison');
    expect(reason('.a ==')).toBe('not_a_comparison');
    expect(reason('.columns["Descrição"] == "x"')).toBe('field_not_kept');
    expect(reason('.paymentData.payer.toString == "x"')).toBe('field_not_kept');
    expect(reason('.paymentData.payer.name == "Ana" and .paymentData.receiver.name == "Bia"')).toBe('both_sides');
    expect(reason('.paymentData.payer.name == "Ana" and .paymentData.receiver.branchNumber == "0001"')).toBe('both_sides');
    expect(reason('.paymentData.payer.documentNumber.value == "abc"')).toBe('value_unreadable');
    expect(reason('.counterparty.document == "***.***.**7-25"')).toBe('value_hidden');
  });

  it('reads back the expression a field rule is shown as to an old app, whatever the rule asks', () => {
    const rules: FieldConditions[] = [
      { document: '11222333000181', direction: 'payer' },
      { branch: '0001', account_number: '*****417', source: 'file' },
      { bank: '260', name: 'Ana "Nina" \\ Reis', category: 'Transfer - PIX', operation_type: 'PIX', payment_method: 'PIX', merchant_document: '11222333000181', merchant_name: 'Olá' },
    ];
    for (const conditions of rules) {
      const text = fieldRuleExpression(conditions);
      expect(ok(text)).toEqual({ ok: true, conditions, needsProof: null, source: null, spelled: true });
    }
    expect(fieldRuleExpression(rules[1]!)).toBe('.bank_data.branch == "0001" and .bank_data.account_number == "*****417" and .bank_data.source == "file"');
    expect(reason('.bank_data.other == "x"')).toBe('field_not_kept');
  });
});
