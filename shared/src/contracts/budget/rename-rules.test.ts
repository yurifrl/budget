import { describe, expect, test } from 'bun:test';

import { MAX_FIELD_RULE_LENGTH } from '../../domain/field-rule';
import { renameRuleSchema } from './outputs';
import { payeesFieldRuleMatches, payeesRenameRulesAdd, payeesRenameRulesUpdate } from './payees';
import { bulkTxnSchema, MAX_STATEMENT_METADATA_BYTES } from './schemas';
import { transactionsBulk } from './transactions';

const b = '11141111111';
const p = '22242222222';
const r = '33343333333';

const add = (match_type: string, condition: string) => payeesRenameRulesAdd.input.safeParse({ budget_id: b, id: p, match_type, condition });
const messages = (res: { success: boolean; error?: { issues: { message: string; path: PropertyKey[] }[] } }) =>
  res.error?.issues.map((i) => `${i.path.join('.')}: ${i.message}`) ?? [];

describe('field rename rules', () => {
  test('field joins the text match types', () => {
    for (const t of ['is', 'starts_with', 'ends_with', 'contains']) expect(add(t, 'NETFLIX').success).toBe(true);
    expect(add('field', '{"document":"11.222.333/0001-81"}').success).toBe(true);
    expect(add('regex', 'NETFLIX').success).toBe(false);
  });

  test('a condition that can never match is refused, naming the field', () => {
    expect(messages(add('field', 'document = 1'))[0]).toStartWith('condition: must be a JSON object with text values');
    expect(messages(add('field', '{"direction":"payer"}'))).toEqual(['condition: needs a condition other than direction and source']);
    expect(messages(add('field', '{"document":"123"}'))).toEqual(['condition: has a value that is not one the field can have (document)']);
    const update = payeesRenameRulesUpdate.input.safeParse({ budget_id: b, id: p, rule_id: r, match_type: 'field', condition: '{"document":"***.***.**7-25"}' });
    expect(messages(update)).toEqual(['condition: has a value with too many hidden positions to ever match (document)']);
    expect(payeesFieldRuleMatches.input.safeParse({ budget_id: b, condition: '{}' }).success).toBe(false);
    expect(payeesFieldRuleMatches.input.safeParse({ budget_id: b, condition: '{"name":"Ana"}' }).success).toBe(true);
  });

  test('an old app may still send an expression: the server judges it', () => {
    expect(add('metadata', '.a ==').success).toBe(true);
  });

  test('a text pattern stays at 200 characters', () => {
    expect(add('contains', 'x'.repeat(200)).success).toBe(true);
    expect(messages(add('contains', 'x'.repeat(201)))).toEqual(['condition: must be at most 200 characters for a text rule']);
    expect(add('metadata', 'x'.repeat(MAX_FIELD_RULE_LENGTH + 1)).success).toBe(false);
  });

  test('the operation docs name the fields', () => {
    expect(payeesRenameRulesAdd.description).toContain('match_type "field"');
    expect(payeesRenameRulesUpdate.description).toContain('merchant_document');
  });

  test('a stored rule of either kind is a valid rule row', () => {
    const row = { id: r, payee_id: p, match_type: 'metadata', condition: '.source == "contabilizei"', created_at: '2026-12-20T00:00:00.000Z' };
    expect(renameRuleSchema.safeParse(row).success).toBe(true);
    expect(renameRuleSchema.safeParse({ ...row, match_type: 'field', condition: '{"name":"Ana"}' }).success).toBe(true);
  });
});

describe('bulk import row metadata', () => {
  const row = { date: '2026-03-12', payee: 'YURI FREIRE LIMA', category_id: null, memo: '', outflow: 3500000, inflow: 0 };

  test('optional and nullable; a JSON object of the original row', () => {
    expect(bulkTxnSchema.safeParse(row).success).toBe(true);
    expect(bulkTxnSchema.safeParse({ ...row, metadata: null }).success).toBe(true);
    const metadata = { source: 'contabilizei', line: 2, columns: { Descrição: 'Pix enviado' }, description: 'Pix enviado\r\nConta: 00109466', counterparty: { account: null } };
    const parsed = bulkTxnSchema.safeParse({ ...row, metadata });
    expect(parsed.success).toBe(true);
    expect(parsed.data?.metadata).toEqual(metadata);
    expect(transactionsBulk.input.safeParse({ budget_id: b, account_id: p, txns: [{ ...row, metadata }] }).success).toBe(true);
  });

  test('not an array or a scalar, and at most 8 KB serialized', () => {
    expect(bulkTxnSchema.safeParse({ ...row, metadata: ['x'] }).success).toBe(false);
    expect(bulkTxnSchema.safeParse({ ...row, metadata: 'x' }).success).toBe(false);
    const fits = { description: 'x'.repeat(MAX_STATEMENT_METADATA_BYTES - 20) };
    expect(bulkTxnSchema.safeParse({ ...row, metadata: fits }).success).toBe(true);
    const big = { description: 'x'.repeat(MAX_STATEMENT_METADATA_BYTES) };
    expect(bulkTxnSchema.safeParse({ ...row, metadata: big }).success).toBe(false);
  });
});
