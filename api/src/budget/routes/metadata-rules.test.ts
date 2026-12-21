/**
 * Payee metadata rules (budget-zywt): a rule whose condition is a jq-subset expression over a row's original data. Here the
 * statement-import side (POST /bulk sends each row's parsed statement row as `metadata`), the 400 an invalid expression gets,
 * and the apply-to-past preview. The bank-sync side is in connections/sync-metadata-rules.test.ts.
 *
 * Through the operations, in process, DB-gated; one budget per test, deleted in afterAll.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Hono } from 'hono';

import { contracts } from '../../catalog';
import { pool } from '../../core/db';
import { dbReady } from '../../core/test-gate';
import { makeOpCaller } from '../../core/test-op';
import { httpOnError } from '../../core/validate';
import type { IdentityUser } from '../../user';
import budget from '../index';
import { newId } from '@shared/id';

const user: IdentityUser = { id: newId(), email: 'metadata-rules@syscd.local', googleSub: null, role: 'user', status: 'active' };
const app = new Hono();
app.onError(httpOnError);
app.use('*', (c, next) => {
  c.set('user', user);
  return next();
});
app.route('/', budget);
const op = makeOpCaller(app, contracts);

const budgets: string[] = [];
async function newBudget(): Promise<{ b: string; empresa: string; itau: string; nubank: string }> {
  const b = newId();
  await pool.query('INSERT INTO budgets (id, name, owner_user_id) VALUES ($1,$2,$3)', [b, 'metadata-rules', user.id]);
  await pool.query('INSERT INTO budget_members (budget_id, user_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [b, user.id]);
  budgets.push(b);
  const account = async (name: string) => {
    const id = newId();
    await pool.query(`INSERT INTO accounts (id, budget_id, name, type, account_group) VALUES ($1,$2,$3,'checking','CASH')`, [id, b, name]);
    return id;
  };
  return { b, empresa: await account('Empresa'), itau: await account('Itau'), nubank: await account('Nubank') };
}
async function payee(b: string, name: string): Promise<string> {
  const res = await op('budget_payees_create', { budget_id: b, name });
  expect(res.status).toBe(201);
  return res.json.id as string;
}
async function transferPayee(b: string, account: string): Promise<string> {
  const { ensureTransferPayee } = await import('../domain/transfer-payees');
  return ensureTransferPayee(pool, b, account);
}
async function rule(b: string, payeeId: string, match_type: string, condition: string): Promise<string> {
  const res = await op('budget_payees_rename_rules_add', { id: payeeId, budget_id: b, match_type, condition });
  expect(res.status, JSON.stringify(res.json)).toBe(201);
  return res.json.id as string;
}

/** The Empresa (Contabilizei) export's same-day pair: two PIX of 3500 to the owner's Itaú and Nubank accounts. */
const description = (agencyAndAccount: string) => `Pix enviado - YURI FREIRE LIMA\n397.***.***-44\nAgência: ${agencyAndAccount}`;
const statementRow = (agencyAndAccount: string, line: number) => ({
  date: '2026-03-12',
  payee: 'YURI FREIRE LIMA',
  memo: '',
  outflow: 3_500_000,
  inflow: 0,
  category_id: null,
  import_payee_name_original: 'YURI FREIRE LIMA',
  metadata: { source: 'contabilizei', line, columns: { Descrição: description(agencyAndAccount) }, description: description(agencyAndAccount) },
});
const ITAU = '9395 / Conta: 00109466';
const NUBANK = '0001 / Conta: 57930417';
const ITAU_RULE = '.description | test("Conta: 00109466")';
const NUBANK_RULE = '.description | test("Conta: 57930417")';

const rows = async (b: string, account: string) =>
  (
    await pool.query<{ id: string; payee_id: string | null; payee: string | null; hint: string | null; metadata: Record<string, unknown> | null; import_payee_name: string | null }>(
      `SELECT t.id, t.payee_id, p.name AS payee, h.account_id AS hint, t.metadata, t.import_payee_name
         FROM transactions t LEFT JOIN payees p ON p.id = t.payee_id LEFT JOIN transfer_hints h ON h.transaction_id = t.id
        WHERE t.budget_id = $1 AND t.account_id = $2 AND NOT t.deleted ORDER BY (t.metadata->>'line')::int NULLS LAST, t.id`,
      [b, account],
    )
  ).rows;

const bulk = (b: string, account: string, txns: unknown[]) => op('budget_transactions_bulk_import', { budget_id: b, account_id: account, txns });

beforeAll(async () => {
  if (!dbReady) return;
  await pool.query(`INSERT INTO users (id, google_sub, email, role, status) VALUES ($1,$2,$3,'user','active')`, [user.id, user.id, user.email]);
});
afterAll(async () => {
  if (!dbReady) return;
  await pool.query('DELETE FROM budgets WHERE id = ANY($1)', [budgets]);
  await pool.query('DELETE FROM users WHERE id = $1', [user.id]);
});

describe.skipIf(!dbReady)('payee metadata rules: statement import', () => {
  test('two same-day -3500 rows of one text go to two payees by the account line in their description, over a text rule', async () => {
    const { b, empresa } = await newBudget();
    await rule(b, await payee(b, 'Yuri (any)'), 'contains', 'YURI');
    const itauPayee = await payee(b, 'Yuri Itau');
    const nubankPayee = await payee(b, 'Yuri Nubank');
    await rule(b, itauPayee, 'metadata', ITAU_RULE);
    await rule(b, nubankPayee, 'metadata', NUBANK_RULE);

    const res = await bulk(b, empresa, [statementRow(ITAU, 3), statementRow(NUBANK, 4)]);
    expect(res.status, JSON.stringify(res.json)).toBe(201);
    expect(res.json).toEqual({ imported: 2, duplicates: 0 });
    const [first, second] = await rows(b, empresa);
    expect(first).toMatchObject({ payee_id: itauPayee, import_payee_name: 'YURI FREIRE LIMA' });
    expect(second).toMatchObject({ payee_id: nubankPayee, import_payee_name: 'YURI FREIRE LIMA' });
    // The parsed statement row is stored with the row.
    expect(first!.metadata).toMatchObject({ source: 'contabilizei', description: description(ITAU) });

    // A re-import of the same file adds nothing.
    expect((await bulk(b, empresa, [statementRow(ITAU, 3), statementRow(NUBANK, 4)])).json).toEqual({ imported: 0, duplicates: 2 });
  });

  test('on transfer payees: each row stays an ordinary payee of its text with a hint for its own account, as a text rule does', async () => {
    const { b, empresa, itau, nubank } = await newBudget();
    await rule(b, await transferPayee(b, itau), 'metadata', ITAU_RULE);
    await rule(b, await transferPayee(b, nubank), 'metadata', NUBANK_RULE);
    expect((await bulk(b, empresa, [statementRow(ITAU, 3), statementRow(NUBANK, 4)])).json).toEqual({ imported: 2, duplicates: 0 });
    const [first, second] = await rows(b, empresa);
    expect(first).toMatchObject({ payee: 'YURI FREIRE LIMA', hint: itau });
    expect(second).toMatchObject({ payee: 'YURI FREIRE LIMA', hint: nubank });
  });

  test('a row without metadata, and a payee chosen in the import screen, take no metadata rule', async () => {
    const { b, empresa } = await newBudget();
    const text = await payee(b, 'Yuri (any)');
    await rule(b, text, 'contains', 'YURI');
    await rule(b, await payee(b, 'Yuri Itau'), 'metadata', ITAU_RULE);
    const { metadata: _m, ...plain } = statementRow(ITAU, 3);
    const chosen = { ...statementRow(ITAU, 4), date: '2026-03-13', payee: 'Mercado', import_payee_name: 'Mercado' };
    expect((await bulk(b, empresa, [plain, chosen])).json).toEqual({ imported: 2, duplicates: 0 });
    const stored = await rows(b, empresa);
    expect(stored.map((r) => r.payee)).toEqual(['Mercado', 'Yuri (any)']);
  });
});

describe.skipIf(!dbReady)('payee metadata rules: the rule operations', () => {
  test('an invalid expression is a 400 naming the error and its position; a valid one is stored as written', async () => {
    const { b } = await newBudget();
    const p = await payee(b, 'Empresa');
    const bad = await op('budget_payees_rename_rules_add', { id: p, budget_id: b, match_type: 'metadata', condition: '.paymentData.payer == ' });
    expect(bad.status).toBe(400);
    expect(bad.json.code).toBe('invalid_input');
    expect(bad.json.error).toMatch(/^condition must be a valid metadata expression: .+ \(at character \d+\)$/);
    const badUpdate = await op('budget_payees_rename_rules_update', {
      id: p,
      budget_id: b,
      rule_id: await rule(b, p, 'metadata', '.a == 1'),
      match_type: 'metadata',
      condition: 'foo(1)',
    });
    expect(badUpdate.status).toBe(400);
    expect(badUpdate.json.error).toBe("condition must be a valid metadata expression: unknown function 'foo' (at character 1)");
    const list = await op('budget_payees_rename_rules_list', { id: p, budget_id: b });
    expect((list.json as { match_type: string; condition: string }[]).map((r) => [r.match_type, r.condition])).toEqual([['metadata', '.a == 1']]);
  });

  test('apply preview counts the past rows a metadata rule wins, by their stored metadata', async () => {
    const { b, empresa } = await newBudget();
    expect((await bulk(b, empresa, [statementRow(ITAU, 3), statementRow(NUBANK, 4), { ...statementRow(ITAU, 5), date: '2026-03-20' }])).json).toMatchObject({ imported: 3 });
    const itauPayee = await payee(b, 'Yuri Itau');
    const ruleId = await rule(b, itauPayee, 'metadata', ITAU_RULE);
    const preview = await op('budget_payees_rename_rules_apply_preview', { id: itauPayee, budget_id: b, rule_id: ruleId });
    expect(preview.status, JSON.stringify(preview.json)).toBe(200);
    expect(preview.json.count).toBe(2);
    expect((preview.json.sample as { date: string }[]).map((r) => r.date)).toEqual(['2026-03-20', '2026-03-12']);
    const applied = await op('budget_payees_rename_rules_apply', { id: itauPayee, budget_id: b, rule_id: ruleId });
    expect(applied.status, JSON.stringify(applied.json)).toBe(200);
    expect((await rows(b, empresa)).map((r) => r.payee_id === itauPayee)).toEqual([true, false, true]);
  });
});
