import { describe, expect, it } from 'bun:test';

import type { FieldConditions } from './field-rule';
import { convertMetadataCondition, fieldRuleExpression } from './metadata-rule-conversion';

const conditionsOf = (expression: string) => convertMetadataCondition(expression)?.conditions;

describe('convertMetadataCondition', () => {
  it('reads what released apps write themselves', () => {
    expect(convertMetadataCondition('.paymentData.payer.branchNumber == "0001" and .paymentData.payer.accountNumber == "03113242-4"')).toEqual({
      conditions: { branch: '0001', account_number: '3113242-4', direction: 'payer' },
      maybePhone: false,
    });
    expect(conditionsOf('.paymentData.receiver.documentNumber.value == "11.222.333/0001-81"')).toEqual({ document: '11222333000181', direction: 'receiver' });
    expect(conditionsOf('.counterparty.agency == "0001" and .counterparty.account == "*****417"')).toEqual({ branch: '0001', account_number: '*****417' });
    expect(convertMetadataCondition('.counterparty.document == "529.982.247-25"')).toEqual({ conditions: { document: '52998224725' }, maybePhone: false });
    expect(conditionsOf('  .merchant.cnpj=="11222333000181"  and  .operationType == "CARTAO" ')).toEqual({ operation_type: 'CARTAO', merchant_document: '11222333000181' });
  });

  it('says that plain digits from a file may be a phone number', () => {
    expect(convertMetadataCondition('.counterparty.document == "31987654321"')?.maybePhone).toBe(true);
    expect(convertMetadataCondition('.paymentData.payer.documentNumber.value == "52998224725"')?.maybePhone).toBe(false);
  });

  it.each([
    '',
    'Netflix',
    '.category',
    '.a ==',
    '.category == "A" and',
    '.category == "A" .operationType == "B"',
    '.category == "A" or .category == "B"',
    '.category == "A" and .category == "B"',
    '.category != "A"',
    '.category == "\\x"',
    '.amount == 10',
    '.description | test("NETFLIX")',
    '.description == "NETFLIX"',
    '.columns["Descrição"] == "x"',
    '.paymentData.payer.toString == "x"',
    '.bank_data.other == "x"',
    '.paymentData.payer.name == "Ana" and .paymentData.receiver.branchNumber == "0001"',
    '.paymentData.payer.documentNumber.value == "abc"',
    '.counterparty.document == "***.***.**7-25"',
  ])('does not take %s', (expression) => {
    expect(convertMetadataCondition(expression)).toBeNull();
  });

  it('reads back the expression a field rule is shown as to an old app, whatever the rule asks', () => {
    const rules: FieldConditions[] = [
      { document: '11222333000181', direction: 'payer' },
      { branch: '0001', account_number: '*****417', source: 'file' },
      { bank: '260', name: 'Ana "Nina" \\ and .x == "Reis', category: 'Transfer - PIX', operation_type: 'PIX', payment_method: 'PIX', merchant_document: '11222333000181', merchant_name: 'Olá' },
    ];
    for (const conditions of rules) expect(convertMetadataCondition(fieldRuleExpression(conditions))).toEqual({ conditions, maybePhone: false });
    expect(fieldRuleExpression(rules[1]!)).toBe('.bank_data.branch == "0001" and .bank_data.account_number == "*****417" and .bank_data.source == "file"');
  });
});
