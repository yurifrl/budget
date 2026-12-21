import { describe, expect, test } from 'bun:test';

import { MAX_EXPRESSION_LENGTH } from '../../domain/metadata-match';
import { renameRuleSchema } from './outputs';
import { payeesRenameRulesAdd, payeesRenameRulesUpdate } from './payees';
import { bulkTxnSchema, MAX_STATEMENT_METADATA_BYTES } from './schemas';
import { transactionsBulk } from './transactions';

const b = '11141111111';
const p = '22242222222';
const r = '33343333333';

const add = (match_type: string, condition: string) => payeesRenameRulesAdd.input.safeParse({ budget_id: b, id: p, match_type, condition });
const messages = (res: { success: boolean; error?: { issues: { message: string; path: PropertyKey[] }[] } }) =>
  res.error?.issues.map((i) => `${i.path.join('.')}: ${i.message}`) ?? [];

describe('metadata rename rules', () => {
  test('metadata joins the text match types', () => {
    for (const t of ['is', 'starts_with', 'ends_with', 'contains']) expect(add(t, 'NETFLIX').success).toBe(true);
    expect(add('metadata', '.description | test("NETFLIX")').success).toBe(true);
    expect(add('regex', 'NETFLIX').success).toBe(false);
  });

  test('a metadata condition must parse; the error names the problem and its 1-based position', () => {
    const ok = add('metadata', '.paymentData.payer.documentNumber.value == "54.066.665/0001-27"');
    expect(ok.success).toBe(true);
    const bad = add('metadata', '.description | test("Conta: 00109466"');
    expect(bad.success).toBe(false);
    expect(messages(bad)).toEqual(["condition: must be a valid metadata expression: expected ')' to close 'test(', found end of input (at character 38)"]);
    const update = payeesRenameRulesUpdate.input.safeParse({ budget_id: b, id: p, rule_id: r, match_type: 'metadata', condition: '.a ==' });
    expect(update.success).toBe(false);
    expect(messages(update)[0]).toMatch(/^condition: must be a valid metadata expression: .* \(at character \d+\)$/);
  });

  test('a metadata condition may be up to the expression cap; a text pattern stays at 200', () => {
    const long = `.description | test("${'a'.repeat(150)}") or .description | test("${'b'.repeat(150)}")`;
    expect(long.length).toBeGreaterThan(200);
    expect(add('metadata', long).success).toBe(true);
    expect(add('contains', 'x'.repeat(200)).success).toBe(true);
    expect(messages(add('contains', 'x'.repeat(201)))).toEqual(['condition: must be at most 200 characters for a text rule']);
    expect(add('metadata', `.a == "${'x'.repeat(MAX_EXPRESSION_LENGTH)}"`).success).toBe(false);
  });

  test('the operation docs carry the syntax note', () => {
    expect(payeesRenameRulesAdd.description).toContain('match_type "metadata"');
    expect(payeesRenameRulesUpdate.description).toContain('test("regex")');
  });

  test('a stored metadata rule is a valid rule row', () => {
    const row = { id: r, payee_id: p, match_type: 'metadata', condition: '.source == "contabilizei"', created_at: '2026-12-20T00:00:00.000Z' };
    expect(renameRuleSchema.safeParse(row).success).toBe(true);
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
