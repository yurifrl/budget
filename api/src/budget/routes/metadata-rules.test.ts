/**
 * Field rules (budget-xbap), the successor of the metadata rules of budget-zywt: a rule whose conditions name fields of the bank
 * data. Here the statement-import side (POST /bulk sends each row's parsed statement row as `metadata`; the rule is matched on
 * who that row says is on the other side), what an old app's metadata rule becomes, trying a rule before saving it, and the
 * apply-to-past preview. The bank-sync side is in connections/sync-metadata-rules.test.ts, the conversion of stored metadata
 * rules in ../domain/rule-conversion.test.ts.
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
import { convertMetadataRules } from '../domain/rule-conversion';
import type { IdentityUser } from '../../user';
import budget from '../index';
import { newId } from '@shared/id';
import type { ConversionReason } from '@shared/domain/metadata-rule-conversion';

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

interface ListedRule {
  id: string;
  match_type: string;
  condition: string;
  weight: number;
  field_condition?: string;
  old_condition?: string;
}
const listed = async (b: string, payeeId: string) => (await op('budget_payees_rename_rules_list', { id: payeeId, budget_id: b })).json as ListedRule[];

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
const ITAU_RULE = '{"account_number":"109466"}';
const NUBANK_RULE = '{"branch":"0001","account_number":"57930417"}';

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

describe.skipIf(!dbReady)('field rules: statement import', () => {
  test('two same-day -3500 rows of one text go to two payees by the account line in their description, over a text rule', async () => {
    const { b, empresa } = await newBudget();
    await rule(b, await payee(b, 'Yuri (any)'), 'contains', 'YURI');
    const itauPayee = await payee(b, 'Yuri Itau');
    const nubankPayee = await payee(b, 'Yuri Nubank');
    await rule(b, itauPayee, 'field', ITAU_RULE);
    await rule(b, nubankPayee, 'field', NUBANK_RULE);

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
    await rule(b, await transferPayee(b, itau), 'field', ITAU_RULE);
    await rule(b, await transferPayee(b, nubank), 'field', NUBANK_RULE);
    expect((await bulk(b, empresa, [statementRow(ITAU, 3), statementRow(NUBANK, 4)])).json).toEqual({ imported: 2, duplicates: 0 });
    const [first, second] = await rows(b, empresa);
    expect(first).toMatchObject({ payee: 'YURI FREIRE LIMA', hint: itau });
    expect(second).toMatchObject({ payee: 'YURI FREIRE LIMA', hint: nubank });
  });

  test('an old expression that was not converted still decides an imported row, a hint too, and nothing on a row without its data', async () => {
    const { b, empresa, itau } = await newBudget();
    const legacy = async (payeeId: string, condition: string) => pool.query("INSERT INTO payee_renaming_rules (budget_id, payee_id, match_type, condition) VALUES ($1, $2, 'metadata', $3)", [b, payeeId, condition]);
    await rule(b, await payee(b, 'Yuri (any)'), 'contains', 'YURI');
    const phone = await payee(b, 'Phone');
    await legacy(phone, '.counterparty.document == "31987654321"');
    await legacy(await transferPayee(b, itau), '.description | test("Conta: 0+109466")');
    const recharge = (line: number, date: string) => {
      const row = statementRow(NUBANK, line);
      return { ...row, date, metadata: { ...row.metadata, description: 'Recarga', counterparty: { name: 'YURI', document: '31987654321', agency: null, account: null } } };
    };
    await bulk(b, empresa, [recharge(1, '2026-03-01'), { ...statementRow(ITAU, 2), date: '2026-03-02' }]);
    await convertMetadataRules(pool, { final: true });
    const kept = (await op('budget_payees_unconverted_rules', { budget_id: b })).json as { reason: string }[];
    expect(kept.map((r) => r.reason).sort()).toEqual(['maybe_phone', 'not_a_comparison']);

    const { metadata: _m, ...plain } = statementRow(ITAU, 0);
    await bulk(b, empresa, [recharge(3, '2026-04-01'), { ...statementRow(ITAU, 4), date: '2026-04-02' }, { ...plain, date: '2026-04-03' }]);
    const stored = await rows(b, empresa);
    const [first, toItau] = stored.filter((r) => [3, 4].includes(Number(r.metadata?.line)));
    expect(first).toMatchObject({ payee_id: phone, hint: null });
    expect(toItau).toMatchObject({ payee: 'YURI FREIRE LIMA', hint: itau });
    expect(stored.find((r) => r.metadata === null)).toMatchObject({ payee: 'Yuri (any)', hint: null });
  });

  test('a row without metadata, and a payee chosen in the import screen, take no field rule', async () => {
    const { b, empresa } = await newBudget();
    const text = await payee(b, 'Yuri (any)');
    await rule(b, text, 'contains', 'YURI');
    await rule(b, await payee(b, 'Yuri Itau'), 'field', ITAU_RULE);
    const { metadata: _m, ...plain } = statementRow(ITAU, 3);
    const chosen = { ...statementRow(ITAU, 4), date: '2026-03-13', payee: 'Mercado', import_payee_name: 'Mercado' };
    expect((await bulk(b, empresa, [plain, chosen])).json).toEqual({ imported: 2, duplicates: 0 });
    const stored = await rows(b, empresa);
    expect(stored.map((r) => r.payee)).toEqual(['Mercado', 'Yuri (any)']);
  });
});

describe.skipIf(!dbReady)('field rules: the rule operations', () => {
  test('one rule has one spelling, and a second payee cannot hold it', async () => {
    const { b } = await newBudget();
    const p = await payee(b, 'Empresa');
    await rule(b, p, 'field', '{"direction":"payer","document":"11.222.333/0001-81"}');
    expect((await listed(b, p))[0]).toMatchObject({ field_condition: '{"document":"11222333000181","direction":"payer"}' });
    const again = { id: await payee(b, 'Outra'), budget_id: b, match_type: 'field', condition: '{"document":"11222333000181","direction":"payer"}' };
    expect((await op('budget_payees_rename_rules_add', again)).json).toMatchObject({ code: 'rename_rule_exists' });
    expect((await op('budget_payees_rename_rules_add', { ...again, condition: '{"document":"123"}' })).status).toBe(400);
  });

  test('a metadata rule of an old app is stored as the field rule it says, or refused', async () => {
    const { b } = await newBudget();
    const p = await payee(b, 'Empresa');
    const id = await rule(b, p, 'metadata', '.counterparty.agency == "0001" and .counterparty.account == "57930417"');
    expect((await listed(b, p)).map((r) => r.field_condition)).toEqual([NUBANK_RULE]);
    for (const condition of ['.a == 1', 'foo(1)', '.description | test("NETFLIX")', '.counterparty.document == "31987654321"']) {
      const refused = await op('budget_payees_rename_rules_add', { id: p, budget_id: b, match_type: 'metadata', condition });
      expect(refused.status).toBe(400);
      expect(refused.json.code).toBe('rename_rule_not_convertible');
      const changed = await op('budget_payees_rename_rules_update', { id: p, budget_id: b, rule_id: id, match_type: 'metadata', condition });
      expect(changed.json.code).toBe('rename_rule_not_convertible');
    }
    expect(await listed(b, p)).toHaveLength(1);
  });

  test('an old expression still in use is not stored a second time as a field rule', async () => {
    const { b } = await newBudget();
    const p = await payee(b, 'Empresa');
    const condition = '.paymentData.receiver.documentNumber.value == "11.222.333/0001-81"';
    await pool.query("INSERT INTO payee_renaming_rules (budget_id, payee_id, match_type, condition) VALUES ($1, $2, 'metadata', $3)", [b, p, condition]);
    const again = await op('budget_payees_rename_rules_add', { id: p, budget_id: b, match_type: 'metadata', condition });
    expect([again.status, again.json.code]).toEqual([409, 'rename_rule_exists']);
    expect(await listed(b, p)).toHaveLength(1);
  });

  test('a rule can be tried before it is saved', async () => {
    const { b, empresa } = await newBudget();
    await bulk(b, empresa, [statementRow(ITAU, 3), statementRow(NUBANK, 4), { ...statementRow(ITAU, 5), date: '2026-03-20' }]);
    const tried = await op('budget_payees_field_rule_matches', { budget_id: b, condition: ITAU_RULE });
    expect(tried.status, JSON.stringify(tried.json)).toBe(200);
    expect(tried.json.count).toBe(2);
    expect(tried.json.sample[0]).toMatchObject({
      date: '2026-03-20',
      amount: -3_500_000,
      account_name: 'Empresa',
      bank_text: 'YURI FREIRE LIMA',
      bank_fields: { source: 'file', direction: 'receiver', branch: '9395', account_number: '109466' },
    });
    expect((await op('budget_payees_field_rule_matches', { budget_id: b, condition: '{"account_number":"57930418"}' })).json).toEqual({ count: 0, sample: [], takes: [] });
  });

  test('trying a rule says whose rows it would take: from which payee, how many, and only what it would win', async () => {
    const { b, empresa } = await newBudget();
    await bulk(b, empresa, [statementRow(ITAU, 3), statementRow(NUBANK, 4), { ...statementRow(ITAU, 5), date: '2026-03-20' }]);
    const [any, old, mine] = [await payee(b, 'Yuri (any)'), await payee(b, 'Old Nubank'), await payee(b, 'Mine')];
    await rule(b, any, 'contains', 'YURI');
    await pool.query("INSERT INTO payee_renaming_rules (budget_id, payee_id, match_type, condition) VALUES ($1, $2, 'metadata', $3)", [b, old, '.description | test("57930417")']);
    const takes = async (condition: string, more: Record<string, unknown> = {}) =>
      ((await op('budget_payees_field_rule_matches', { budget_id: b, condition, ...more })).json.takes as { payee_name: string; count: number }[]).map((t) => [t.payee_name, t.count]);
    const all = '{"name":"YURI FREIRE LIMA"}';
    expect(await takes(ITAU_RULE)).toEqual([['Yuri (any)', 2]]);
    // An old expression is before a rule on a name, and after one on an account.
    expect(await takes(all)).toEqual([['Yuri (any)', 2]]);
    expect(await takes(NUBANK_RULE)).toEqual([['Old Nubank', 1]]);
    expect(await takes(all, { weight: 1 })).toEqual([['Yuri (any)', 2], ['Old Nubank', 1]]);
    expect(await takes(all, { weight: -1 })).toEqual([]);
    expect(await takes(ITAU_RULE, { payee_id: any })).toEqual([]);
    // A rule being changed is not its own rival, and keeps what it has.
    const id = await rule(b, mine, 'field', ITAU_RULE);
    expect(await takes(all, { payee_id: mine, rule_id: id })).toEqual([]);
    expect(await takes(all, { payee_id: any })).toEqual([]);
  });

  test('apply preview counts the past rows a field rule wins, by their typed columns', async () => {
    const { b, empresa } = await newBudget();
    expect((await bulk(b, empresa, [statementRow(ITAU, 3), statementRow(NUBANK, 4), { ...statementRow(ITAU, 5), date: '2026-03-20' }])).json).toMatchObject({ imported: 3 });
    const itauPayee = await payee(b, 'Yuri Itau');
    const ruleId = await rule(b, itauPayee, 'field', ITAU_RULE);
    const preview = await op('budget_payees_rename_rules_apply_preview', { id: itauPayee, budget_id: b, rule_id: ruleId });
    expect(preview.status, JSON.stringify(preview.json)).toBe(200);
    expect(preview.json.count).toBe(2);
    expect((preview.json.sample as { date: string }[]).map((r) => r.date)).toEqual(['2026-03-20', '2026-03-12']);
    const applied = await op('budget_payees_rename_rules_apply', { id: itauPayee, budget_id: b, rule_id: ruleId });
    expect(applied.status, JSON.stringify(applied.json)).toBe(200);
    expect((await rows(b, empresa)).map((r) => r.payee_id === itauPayee)).toEqual([true, false, true]);
  });
});

/** The installed iOS app and a web tab left open: they know no `field` type, and send back what they were given. */
describe.skipIf(!dbReady)('field rules: an app from before them', () => {
  const COMPANY_RULE = '{"document":"11222333000181","direction":"payer"}';
  const save = (b: string, p: string, rule_id: string, body: { match_type: string; condition: string; weight?: number }) =>
    op('budget_payees_rename_rules_update', { id: p, budget_id: b, rule_id, ...body });
  const stored = async (id: string) => (await pool.query('SELECT match_type, condition, weight FROM payee_renaming_rules WHERE id = $1', [id])).rows[0];
  const oldTypes = ['is', 'starts_with', 'ends_with', 'contains', 'metadata'];

  test('is given every rule with a type it knows, wherever rules are returned', async () => {
    const { b, itau } = await newBudget();
    const p = await payee(b, 'Empresa');
    const expression = '.bank_data.document == "11222333000181" and .bank_data.direction == "payer"';
    const added = await op('budget_payees_rename_rules_add', { id: p, budget_id: b, match_type: 'field', condition: COMPANY_RULE });
    expect(added.json).toMatchObject({ match_type: 'metadata', condition: expression, field_condition: COMPANY_RULE });
    expect(added.json).not.toHaveProperty('alias');
    const saved = await save(b, p, added.json.id, { match_type: 'field', condition: COMPANY_RULE, weight: 2 });
    expect(saved.json).toMatchObject({ match_type: 'metadata', condition: expression, field_condition: COMPANY_RULE, weight: 2 });
    await rule(b, await transferPayee(b, itau), 'field', ITAU_RULE);
    await rule(b, p, 'contains', 'EMPRESA');
    const payees = (await op('budget_payees_list', { budget_id: b, include_transfers: 'true' })).json as { id: string; rename_rules: ListedRule[] }[];
    const all = [...payees.flatMap((row) => row.rename_rules), ...(await listed(b, p))];
    expect(all).toHaveLength(5);
    for (const row of all) {
      expect(oldTypes).toContain(row.match_type);
      expect(typeof row.condition).toBe('string');
    }
    expect(all.find((row) => row.match_type === 'contains')).not.toHaveProperty('field_condition');
  });

  test('saves a rule back unchanged, with a weight, and edited; never as a text rule', async () => {
    const { b } = await newBudget();
    const p = await payee(b, 'Empresa');
    for (const [type, condition, field] of [
      ['field', COMPANY_RULE, COMPANY_RULE],
      ['metadata', '.counterparty.agency == "0001" and .counterparty.account == "057930417"', NUBANK_RULE],
    ] as const) {
      const id = await rule(b, p, type, condition);
      const shown = (await listed(b, p)).find((r) => r.id === id)!;
      expect((await save(b, p, id, { match_type: shown.match_type, condition: shown.condition, weight: 5 })).status).toBe(200);
      expect(await stored(id)).toEqual({ match_type: 'field', condition: field, weight: 5 });
      expect((await listed(b, p)).find((r) => r.id === id)).toMatchObject({ condition: shown.condition });
      for (const match_type of ['contains', 'is', 'starts_with', 'ends_with']) {
        for (const text of [shown.condition, field]) {
          const refused = await save(b, p, id, { match_type, condition: text });
          expect([refused.status, refused.json.code]).toEqual([400, 'rename_rule_is_field']);
        }
      }
      expect(await stored(id)).toEqual({ match_type: 'field', condition: field, weight: 5 });
    }
    const [company] = await listed(b, p);
    await save(b, p, company!.id, { match_type: 'metadata', condition: company!.condition.replace('"payer"', '"receiver"') });
    expect(await stored(company!.id)).toMatchObject({ match_type: 'field', condition: '{"document":"11222333000181","direction":"receiver"}' });
    // The text is there on purpose: a text rule.
    expect((await save(b, p, company!.id, { match_type: 'contains', condition: 'EMPRESA' })).status).toBe(200);
  });

  test('"Not a transfer" on the old Transfers page finds the rule of the new page by its own expression, and its undo puts the same rule back', async () => {
    const { b, empresa, itau, nubank } = await newBudget();
    const counterparty = { name: 'Yuri', document: null, agency: '9395', account: '00109466' };
    const row = statementRow(ITAU, 3);
    expect((await bulk(b, empresa, [{ ...row, metadata: { ...row.metadata, counterparty } }, statementRow(NUBANK, 4)])).status).toBe(201);
    const condition = '{"branch":"9395","account_number":"109466"}';
    const to = await transferPayee(b, itau);
    await rule(b, to, 'field', condition);
    // What that page builds from the row's JSON (`counterpartyRules` before budget-xbap).
    const expression = '.counterparty.agency == "9395" and .counterparty.account == "00109466"';
    const [shown] = await listed(b, to);
    expect(shown).toMatchObject({ match_type: 'metadata', condition: expression, field_condition: condition });
    expect((await op('budget_payees_rename_rules_remove', { id: to, budget_id: b, rule_id: shown!.id })).status).toBe(204);
    expect(await listed(b, to)).toEqual([]);
    const back = await op('budget_payees_rename_rules_add', { id: to, budget_id: b, match_type: 'metadata', condition: expression });
    expect(back.json).toMatchObject({ condition: expression, field_condition: condition });
    // It never was an expression, so it is still judged by its fields; a new weight does not change that.
    expect(back.json).not.toHaveProperty('old_condition');
    expect((await save(b, to, back.json.id, { match_type: 'metadata', condition: expression, weight: 5 })).status).toBe(200);
    const [weighed] = await listed(b, to);
    expect(weighed).toMatchObject({ condition: expression, field_condition: condition, weight: 5 });
    expect(weighed).not.toHaveProperty('old_condition');
    // A rule no row carries the parsed party for is spelled from its conditions.
    const other = await transferPayee(b, nubank);
    await rule(b, other, 'field', NUBANK_RULE);
    expect((await listed(b, other))[0]!.condition).toBe('.bank_data.branch == "0001" and .bank_data.account_number == "57930417"');
  });

  test('an expression it writes decides as that expression, also after an undo and in a budget started from this one', async () => {
    const { b, empresa } = await newBudget();
    const [p, any] = [await payee(b, 'Ana'), await payee(b, 'Any')];
    await rule(b, any, 'contains', 'YURI');
    const row = (account: string, line: number) => ({ ...statementRow(ITAU, line), metadata: { ...statementRow(ITAU, line).metadata, counterparty: { name: 'Yuri', document: null, agency: '9395', account } } });
    const expression = '.counterparty.agency == "9395" and .counterparty.account == "109466"';
    const condition = '{"branch":"9395","account_number":"109466"}';
    const id = await rule(b, p, 'metadata', expression);
    await bulk(b, empresa, [row('109466', 1), row('00109466', 2)]);
    expect((await rows(b, empresa)).map((r) => r.payee)).toEqual(['Ana', 'Any']);
    // Trying it unchanged counts what it holds for; with other conditions, or as a new rule, what those hold for.
    const count = async (body: Record<string, unknown>) => (await op('budget_payees_field_rule_matches', { budget_id: b, ...body })).json.count;
    expect(await count({ condition, rule_id: id })).toBe(1);
    expect(await count({ condition })).toBe(2);
    expect(await count({ condition: ITAU_RULE, rule_id: id })).toBe(2);

    await op('budget_payees_rename_rules_remove', { id: p, budget_id: b, rule_id: id });
    await rule(b, p, 'metadata', expression);
    expect((await listed(b, p))[0]).toMatchObject({ field_condition: condition, old_condition: expression });
    await bulk(b, empresa, [row('00109466', 3)]);
    expect((await rows(b, empresa)).at(-1)!.payee).toBe('Any');

    const fresh = await op('budget_fresh_start', { budget_id: b });
    expect(fresh.status, JSON.stringify(fresh.json)).toBe(200);
    const freshId = fresh.json.created.id as string;
    budgets.push(freshId);
    const copied = await pool.query<{ id: string }>("SELECT id FROM payees WHERE budget_id = $1 AND name = 'Ana'", [freshId]);
    expect((await listed(freshId, copied.rows[0]!.id))[0]).toMatchObject({ field_condition: condition, old_condition: expression });
  });

  /** One old rule per reason it can have stayed an expression for; `field`: the rule that already says the same. */
  const unconverted: Record<ConversionReason | 'not_checked', { condition: string; field?: string }> = {
    not_a_comparison: { condition: '.note | test("^legacy")' },
    field_not_kept: { condition: '.providerCode == "B"' },
    both_sides: { condition: '.paymentData.payer.branchNumber == "1111" and .paymentData.receiver.branchNumber == "2222"' },
    own_side: { condition: '.paymentData.receiver.branchNumber == "3333"' },
    other_party_unknown: { condition: '.paymentData.receiver.branchNumber == "4444"' },
    value_unreadable: { condition: '.paymentData.payer.documentNumber.value == "SEM"' },
    value_hidden: { condition: '.paymentData.payer.documentNumber.value == "***.***.**7-25"' },
    maybe_phone: { condition: '.counterparty.document == "31987654321"' },
    different_rows: { condition: '.paymentData.payer.accountNumber == "12345-6"' },
    same_rule_exists: { condition: '.merchant.name == "Loja H"', field: '{"merchant_name":"Loja H"}' },
    same_rule_other_payee: { condition: '.merchant.name == "Loja I"', field: '{"merchant_name":"Loja I"}' },
    changes_winner: { condition: '.merchant.name == "Loja J"' },
    not_proven: { condition: '.merchant.name == "Loja K"' },
    not_checked: { condition: '.note | test("^unseen")' },
  };
  for (const [reason, { condition, field }] of Object.entries(unconverted)) {
    test(`undoing the removal of an old rule puts it back as it was: ${reason}`, async () => {
      const { b } = await newBudget();
      const p = await payee(b, 'Old');
      if (field) await rule(b, reason === 'same_rule_exists' ? p : await payee(b, 'Other'), 'field', field);
      const { rows: [old] } = await pool.query<{ id: string }>(
        "INSERT INTO payee_renaming_rules (budget_id, payee_id, match_type, condition, weight) VALUES ($1, $2, 'metadata', $3, 3) RETURNING id",
        [b, p, condition],
      );
      if (reason !== 'not_checked') {
        await pool.query('INSERT INTO rename_rule_conversions (rule_id, budget_id, old_condition, reason, rows_before) VALUES ($1, $2, $3, $4, 7)', [old!.id, b, condition, reason]);
      }
      const list = async () => ((await op('budget_payees_unconverted_rules', { budget_id: b })).json as Record<string, unknown>[]).map(({ rule_id: _id, ...rest }) => rest);
      const before = await list();
      expect(before).toMatchObject([{ condition, reason }]);
      expect((await op('budget_payees_rename_rules_remove', { id: p, budget_id: b, rule_id: old!.id })).status).toBe(204);
      expect(await list()).toEqual([]);
      const back = await op('budget_payees_rename_rules_add', { id: p, budget_id: b, match_type: 'metadata', condition, weight: 3 });
      expect(back.status, JSON.stringify(back.json)).toBe(201);
      expect(await stored(back.json.id)).toEqual({ match_type: 'metadata', condition, weight: 3 });
      expect(await list()).toEqual(before);
    });
  }

  test('an old rule comes back for an hour, not later', async () => {
    const { b } = await newBudget();
    const p = await payee(b, 'Old');
    const { condition } = unconverted.not_a_comparison;
    const { rows: [old] } = await pool.query<{ id: string }>("INSERT INTO payee_renaming_rules (budget_id, payee_id, match_type, condition) VALUES ($1, $2, 'metadata', $3) RETURNING id", [b, p, condition]);
    await op('budget_payees_rename_rules_remove', { id: p, budget_id: b, rule_id: old!.id });
    await pool.query("UPDATE rename_rule_conversions SET decided_at = now() - interval '2 hours' WHERE budget_id = $1", [b]);
    const late = await op('budget_payees_rename_rules_add', { id: p, budget_id: b, match_type: 'metadata', condition });
    expect([late.status, late.json.code]).toEqual([400, 'rename_rule_not_convertible']);
  });

  test('an edited expression decides, also when it says the same fields', async () => {
    const { b, empresa } = await newBudget();
    const p = await payee(b, 'Ana');
    await rule(b, await payee(b, 'Any'), 'contains', 'YURI');
    const by = (document: string) => `.counterparty.document == "${document}"`;
    // A second import takes a row of the same day and amount for one it has.
    const row = (document: string, line: number) => ({ ...statementRow(ITAU, line), outflow: 1000 * line, metadata: { ...statementRow(ITAU, line).metadata, counterparty: { name: 'Yuri', document, agency: null, account: null } } });
    const id = await rule(b, p, 'metadata', by('100.007.919-11'));
    // A stored row carries the digits as a document, so they are not taken for a phone number.
    await bulk(b, empresa, [row('100.007.919-11', 1)]);
    const winners = async () => (await rows(b, empresa)).map((r) => r.payee);

    const edited = await save(b, p, id, { match_type: 'metadata', condition: by('10000791911') });
    expect([edited.status, edited.json.old_condition]).toEqual([200, by('10000791911')]);
    await bulk(b, empresa, [row('10000791911', 2), row('100.007.919-11', 3)]);
    expect(await winners()).toEqual(['Ana', 'Ana', 'Any']);

    // A new weight in the new app is not an edit of the expression.
    await save(b, p, id, { match_type: 'field', condition: '{"document":"10000791911"}', weight: 2 });
    expect((await listed(b, p))[0]).toMatchObject({ old_condition: by('10000791911'), weight: 2 });

    // Spelled from its fields it is judged by them.
    await save(b, p, id, { match_type: 'metadata', condition: '.bank_data.document == "10000791911"' });
    expect((await listed(b, p))[0]).not.toHaveProperty('old_condition');
    await bulk(b, empresa, [row('100.007.919-11', 4)]);
    expect(await winners()).toEqual(['Ana', 'Ana', 'Any', 'Ana']);
  });

  test('a rule spelled from its fields has no expression of its own', async () => {
    const { b, empresa } = await newBudget();
    const p = await payee(b, 'Empresa');
    await rule(b, p, 'metadata', '.bank_data.account_number  ==  "109466"');
    expect((await listed(b, p))[0]).not.toHaveProperty('old_condition');
    await bulk(b, empresa, [statementRow(ITAU, 1)]);
    expect((await rows(b, empresa))[0]!.payee).toBe('Empresa');
  });

  test('two rules an old app knows by one expression both come back, and an old removal does not name a new rule', async () => {
    const { b, empresa, itau, nubank } = await newBudget();
    const text = 'Pix enviado - Davi\n12345678909\nAgência: 0001 / Conta: 777-1';
    const row = { ...statementRow('0001 / Conta: 777-1', 3), metadata: { source: 'contabilizei', line: 3, columns: {}, description: text, counterparty: { name: 'Davi', document: '12345678909', agency: '0001', account: '777-1' } } };
    await bulk(b, empresa, [row]);
    const to = await transferPayee(b, itau);
    const conditions = ['{"branch":"0001","account_number":"777-1"}', '{"document":"12345678909"}'];
    for (const condition of conditions) await rule(b, to, 'field', condition);
    const shown = await listed(b, to);
    expect(shown[0]!.condition).toBe(shown[1]!.condition);
    const remove = async () => {
      for (const r of await listed(b, to)) await op('budget_payees_rename_rules_remove', { id: to, budget_id: b, rule_id: r.id });
    };
    const add = (id: string) => op('budget_payees_rename_rules_add', { id, budget_id: b, match_type: 'metadata', condition: shown[0]!.condition });
    await remove();
    for (const _ of shown) expect((await add(to)).status).toBe(201);
    expect((await listed(b, to)).map((r) => r.field_condition!).sort()).toEqual([...conditions].sort());
    await remove();
    await pool.query("UPDATE rename_rule_conversions SET decided_at = now() - interval '2 hours' WHERE budget_id = $1", [b]);
    expect((await add(await transferPayee(b, nubank))).json.field_condition).toBe(conditions[0]);
    expect((await add(to)).json.code).toBe('rename_rule_exists');
  });

  test('a document written without punctuation is taken when a stored row carries it as a document', async () => {
    const { b, empresa, itau } = await newBudget();
    const text = 'Pix enviado - Davi\n12345678909\nAgência: 0001 / Conta: 777-1';
    const row = { ...statementRow('0001 / Conta: 777-1', 3), metadata: { source: 'contabilizei', line: 3, columns: {}, description: text, counterparty: { name: 'Davi', document: '12345678909', agency: '0001', account: '777-1' } } };
    expect((await bulk(b, empresa, [row])).status).toBe(201);
    const to = await transferPayee(b, itau);
    const add = (digits: string) => op('budget_payees_rename_rules_add', { id: to, budget_id: b, match_type: 'metadata', condition: `.counterparty.document == "${digits}"` });
    expect((await add('12345678909')).json).toMatchObject({ field_condition: '{"document":"12345678909"}' });
    expect((await add('31987654321')).json.code).toBe('rename_rule_not_convertible');
  });
});

describe.skipIf(!dbReady)("field rules: the budget's own documents", () => {
  const OWN = '52998224725';
  const holds = (b: string, account: string, document: string) =>
    pool.query(`INSERT INTO account_identities (account_id, budget_id, document, document_type, document_source) VALUES ($1, $2, $3, 'cpf', 'user')`, [account, b, document]);
  /** Two accounts of one person, and the transfer payee of the first. */
  async function ownBudget() {
    const made = await newBudget();
    await holds(made.b, made.itau, OWN);
    await holds(made.b, made.nubank, OWN);
    return { ...made, to: await transferPayee(made.b, made.itau) };
  }
  const add = (b: string, id: string, match_type: string, condition: unknown) =>
    op('budget_payees_rename_rules_add', { id, budget_id: b, match_type, condition: typeof condition === 'string' ? condition : JSON.stringify(condition) });
  const refused = (res: { status: number; json: { code?: string } }) => expect([res.status, res.json.code]).toEqual([400, 'rename_rule_own_document']);

  test('a new rule cannot send an own document to one account, whoever writes it', async () => {
    const { b, to, empresa } = await ownBudget();
    for (const more of [{}, { name: 'Yuri' }, { direction: 'receiver' }, { source: 'file' }, { category: 'Transfers' }]) refused(await add(b, to, 'field', { document: OWN, ...more }));
    refused(await add(b, to, 'field', { document: '529.982.247-25' }));
    refused(await add(b, to, 'field', { document: '***982247**' }));
    // An old app says it as an expression.
    refused(await add(b, to, 'metadata', '.paymentData.receiver.documentNumber.value == "529.982.247-25"'));
    // Not even to an account whose own details are not filled in.
    refused(await add(b, await transferPayee(b, empresa), 'field', { document: OWN }));
    expect(await listed(b, to)).toEqual([]);
  });

  test('what tells the accounts apart, somebody else, and an ordinary payee are fine', async () => {
    const { b, to } = await ownBudget();
    for (const more of [{ bank: '341' }, { branch: '9395', account_number: '109466' }]) await rule(b, to, 'field', JSON.stringify({ document: OWN, ...more }));
    await rule(b, to, 'field', '{"document":"11144477735"}');
    await rule(b, await payee(b, 'Eu'), 'field', JSON.stringify({ document: OWN }));
  });

  test('a rule that is there keeps working: a new weight, and the undo of its removal', async () => {
    const { b, to } = await newBudget().then(async (made) => ({ ...made, to: await transferPayee(made.b, made.itau) }));
    const condition = JSON.stringify({ document: OWN });
    const id = await rule(b, to, 'field', condition);
    const other = await rule(b, to, 'field', '{"document":"11144477735"}');
    await holds(b, (await pool.query<{ id: string }>(`SELECT id FROM accounts WHERE budget_id = $1 AND name = 'Itau'`, [b])).rows[0]!.id, OWN);

    const save = (rule_id: string, weight: number) => op('budget_payees_rename_rules_update', { id: to, budget_id: b, rule_id, match_type: 'field', condition, weight });
    expect((await save(id, 4)).status).toBe(200);
    await op('budget_payees_rename_rules_remove', { id: to, budget_id: b, rule_id: id });
    // Turning another rule into it is no undo.
    refused(await save(other, 0));
    expect((await add(b, to, 'field', condition)).status).toBe(201);

    const again = (await listed(b, to)).find((r) => r.field_condition === condition)!;
    await op('budget_payees_rename_rules_remove', { id: to, budget_id: b, rule_id: again.id });
    await pool.query(`UPDATE rename_rule_conversions SET decided_at = now() - interval '2 hours' WHERE budget_id = $1`, [b]);
    refused(await add(b, to, 'field', condition));
  });

  test('an own-document rule that comes from an expression is undone with it, and its weight', async () => {
    const { b, itau } = await newBudget();
    const to = await transferPayee(b, itau);
    const condition = '.counterparty.document == "529.982.247-25"';
    const undo = () => op('budget_payees_rename_rules_add', { id: to, budget_id: b, match_type: 'metadata', condition, weight: 3 });
    expect((await undo()).status).toBe(201);
    await holds(b, itau, OWN);
    const [before] = await listed(b, to);
    expect(before).toMatchObject({ old_condition: condition, weight: 3 });
    await op('budget_payees_rename_rules_remove', { id: to, budget_id: b, rule_id: before!.id });
    expect((await undo()).status).toBe(201);
    expect((await listed(b, to))[0]).toMatchObject({ field_condition: before!.field_condition, old_condition: condition, weight: 3 });
  });

  test('a payee card says which rows name an own document, and the register does not group by one', async () => {
    const { b, empresa, itau } = await ownBudget();
    const from = (document: string, line: number) => ({
      ...statementRow(ITAU, line),
      outflow: 1000 * line,
      metadata: { source: 'contabilizei', line, columns: {}, description: 'PIX', counterparty: { name: 'Yuri', document, agency: null, account: null } },
    });
    await bulk(b, empresa, [from('529.982.247-25', 1), from('***.982.247-**', 2), from('111.444.777-35', 3)]);
    const [first] = await rows(b, empresa);
    expect((await op('budget_payees_set_answer', { id: first!.payee_id, budget_id: b, answer: { kind: 'transfer', account_id: itau } })).status).toBe(200);

    const cards = (await op('budget_transfer_payees_list', { budget_id: b })).json as { rows: { amount: number; other_party_is_own?: boolean }[] }[];
    const own = cards.flatMap((card) => card.rows).map((r) => [r.amount, r.other_party_is_own]);
    expect(own.sort((x, y) => Number(y[0]) - Number(x[0]))).toEqual([[-1000, true], [-2000, true], [-3000, false]]);

    const register = (await op('budget_transactions_list', { budget_id: b })).json as { amount: number; counterparty_key?: string }[];
    expect(register.filter((r) => r.counterparty_key).map((r) => r.amount)).toEqual([-3000]);
  });
});
