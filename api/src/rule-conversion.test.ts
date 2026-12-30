/**
 * Stored `metadata` rules becoming field rules (budget-xbap), on Postgres: a converted rule holds for exactly the rows its
 * expression held for, in the apply preview too; every other rule is left as it was, works as before and is listed with the reason.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { fieldRuleHolds, parseFieldRule } from '@shared/domain/field-rule';
import type { ConversionReason } from '@shared/domain/metadata-rule-conversion';
import { evaluateMatch, parseMatchExpression } from '@shared/domain/metadata-match';
import { cleanupFixtures, newAccount, newBudget, newPayee, type BudgetFixture } from './categorize/testing';
import { backfillBankIdentity } from './connections';
import { pool } from './core/db';
import { dbReady } from './core/test-gate';
import { listImportedBankFields } from './budget/store/bank-fields';
import { groupPreview, withFieldRules } from './categorize/group-store';
import { listMetadataRules, listUnconvertedRules, recordConversion, rewriteRule } from './budget/store/rule-conversion';
import { planRuleApply } from './budget/domain/rename-apply';
import { conversionSummary, convertMetadataRules, type ConversionResult } from './budget/domain/rule-conversion';
import { typedRulesReport } from './budget/domain/rule-report';
import { backfillStatementRows } from './budget/domain/statement-backfill';

const OWN = { documentNumber: { type: 'CPF', value: '529.982.247-25' }, branchNumber: '0001', accountNumber: '555-1' };
const COMPANY = { name: 'ACME LTDA', documentNumber: { type: 'CNPJ', value: '11.222.333/0001-81' }, branchNumber: '0001', accountNumber: '03113242-4' };
const FRIEND = { name: 'Bia Reis', documentNumber: { type: 'CPF', value: '***.444.777-**' }, branchNumber: '9395', accountNumber: '10946-6' };

describe.skipIf(!dbReady)('converting metadata rules', () => {
  let b: BudgetFixture;
  let account: string;
  let second: string;
  let seq = 0;

  async function insert(amount: number, text: string, importId: string, metadata: unknown, on = account): Promise<string> {
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO transactions (budget_id, account_id, date, amount, cleared, approved, repeat, deleted, import_id, import_payee_name, import_payee_name_original, metadata)
       VALUES ($1, $2, '2026-12-01', $3, 'cleared', false, 'never', false, $4, $5, $5, $6) RETURNING id`,
      [b.budgetId, on, amount, importId, text, metadata === null ? null : JSON.stringify(metadata)],
    );
    return rows[0]!.id;
  }
  /** A row as an older version stored it: the JSON only. */
  async function bank(amount: number, raw: Record<string, unknown>, text = 'Pix', on = account): Promise<string> {
    const n = ++seq;
    const id = await insert(amount, text, `pluggy:${n}`, null, on);
    await pool.query(
      `INSERT INTO connection_transactions (transaction_id, budget_id, provider, external_transaction_id, last_synced_payload, blocked, raw_payload)
       VALUES ($1, $2, 'pluggy', $3, $4, false, $5)`,
      [id, b.budgetId, `x${n}`, JSON.stringify({ date: '2026-12-01', amount, memo: '', payee: '' }), JSON.stringify({ accountId: on === account ? 'up' : 'up2', description: text, ...raw })],
    );
    return id;
  }
  const file = (amount: number, description: string, counterparty: Record<string, string | null> | null) =>
    insert(amount, description.split('\n')[0]!, `YNAB:${amount}:2026-12-01:x:${++seq}`, { source: 'contabilizei', line: seq, columns: {}, description, counterparty });

  const rule = async (condition: string, weight = 0, payee?: string): Promise<string> => {
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO payee_renaming_rules (budget_id, payee_id, match_type, condition, weight) VALUES ($1, $2, 'metadata', $3, $4) RETURNING id`,
      [b.budgetId, payee ?? (await newPayee(b.budgetId, `payee ${++seq}`)), condition, weight],
    );
    return rows[0]!.id;
  };
  const fill = async () => {
    await backfillBankIdentity(pool);
    await backfillStatementRows(pool);
  };
  const mine = (result: ConversionResult) => ({
    converted: Object.fromEntries(result.converted.filter((r) => r.budget_id === b.budgetId).map((r) => [r.rule_id, r.new_condition])),
    not: Object.fromEntries(result.not_converted.filter((r) => r.budget_id === b.budgetId).map((r) => [r.rule_id, r.reason])),
  });
  const storedRule = async (id: string) => (await pool.query('SELECT match_type, condition, weight FROM payee_renaming_rules WHERE id = $1', [id])).rows[0];

  /** The rows an expression held for, by the old evaluator over the stored JSON. */
  async function heldBefore(condition: string): Promise<string[]> {
    const parsed = parseMatchExpression(condition);
    if (!parsed.ok) throw new Error(parsed.error);
    const { rows } = await pool.query<{ id: string; json: unknown }>(
      `SELECT t.id, coalesce(cs.raw_payload, t.metadata) AS json FROM transactions t LEFT JOIN connection_transactions cs ON cs.transaction_id = t.id
        WHERE t.budget_id = $1`,
      [b.budgetId],
    );
    return rows.filter((r) => evaluateMatch(parsed.expr, r.json)).map((r) => r.id).sort();
  }
  async function heldNow(condition: string): Promise<string[]> {
    const parsed = parseFieldRule(condition);
    if (!parsed.ok) throw new Error(parsed.problem.code);
    return (await listImportedBankFields(pool, b.budgetId)).filter((r) => fieldRuleHolds(parsed.conditions, r.bank_fields)).map((r) => r.id).sort();
  }

  /** With this rule alone in the budget, so no other one wins its rows. */
  const alone = async (id: string, check: () => Promise<void>) => {
    const others = await pool.query<{ id: string }>('UPDATE payees SET deleted = true WHERE budget_id = $1 AND id <> (SELECT payee_id FROM payee_renaming_rules WHERE id = $2) RETURNING id', [b.budgetId, id]);
    await check();
    await pool.query('UPDATE payees SET deleted = false WHERE id = ANY($1)', [others.rows.map((r) => r.id)]);
  };

  /** The past rows a rule wins today. */
  const applies = async (id: string) => (await planRuleApply(pool, b.budgetId, id)).changes.map((c) => c.row.id).sort();
  const paid = (receiver: Record<string, unknown>) => bank(-1_000, { paymentData: { payer: OWN, receiver } });

  beforeEach(async () => {
    b = await newBudget('rule-conversion');
    account = await newAccount(b.budgetId, 'Bank');
    // Who holds the account, as the sync stored it: it says which side of a payment is the other one.
    await pool.query("UPDATE accounts SET external_account_id = 'up' WHERE id = $1", [account]);
    await pool.query(
      `INSERT INTO account_identities (account_id, budget_id, document, document_type, document_source, branch, branch_source, account_number, account_number_source)
       VALUES ($1, $2, '52998224725', 'cpf', 'bank', '0001', 'bank', '555-1', 'bank')`,
      [account, b.budgetId],
    );
    await bank(200_000, { category: 'Transfers', operationType: 'PIX', paymentData: { payer: COMPANY, receiver: OWN, paymentMethod: 'PIX' } });
    await bank(-90_000, { category: 'Transfers', operationType: 'PIX', paymentData: { payer: OWN, receiver: COMPANY, paymentMethod: 'PIX' } });
    await bank(-50_000, { category: 'Transfers', operationType: 'TED', paymentData: { payer: OWN, receiver: FRIEND, paymentMethod: 'TED' } });
    await bank(-12_000, { category: 'Groceries', operationType: 'CARTAO', merchant: { name: 'Mercado Azul', cnpj: '99888777000166' } });
    await file(-70_000, 'Pix enviado - Bia Reis\n***.444.777-**\nAgência: 9395 / Conta: 10946-6', { name: 'Bia Reis', document: '***.444.777-**', agency: '9395', account: '10946-6' });
    await file(-71_000, 'Pix enviado - Caio\nAgência: 0001 / Conta: *****417', { name: 'Caio', document: null, agency: '0001', account: '*****417' });
    // The file parser took the phone number for a document.
    await file(-15_000, 'Recarga de celular\n31987654321', { name: 'Recarga', document: '31987654321', agency: null, account: null });
  });
  afterEach(cleanupFixtures);

  test('a converted rule holds for exactly the rows its expression held for, and the apply preview offers the same ones', async () => {
    const conditions: Record<string, string> = {
      '.paymentData.payer.documentNumber.value == "11.222.333/0001-81"': '{"document":"11222333000181","direction":"payer"}',
      '.paymentData.receiver.branchNumber == "0001" and .paymentData.receiver.accountNumber == "03113242-4"':
        '{"branch":"0001","account_number":"3113242-4","direction":"receiver"}',
      // The same account is named by a file and by the bank: the rule stays with the file's rows, as it was.
      '.counterparty.agency == "9395" and .counterparty.account == "10946-6"': '{"branch":"9395","account_number":"10946-6","source":"file"}',
      '.counterparty.agency == "0001" and .counterparty.account == "*****417"': '{"branch":"0001","account_number":"*****417"}',
      '.description | test("Conta: \\\\*+417")': '',
      '.merchant.cnpj == "99888777000166"': '{"merchant_document":"99888777000166"}',
      '.category == "Transfers" and .paymentData.paymentMethod == "TED"': '{"category":"Transfers","payment_method":"TED"}',
      '.operationType == "PIX"': '{"operation_type":"PIX"}',
    };
    const ids = new Map<string, string>();
    const before = new Map<string, string[]>();
    for (const condition of Object.keys(conditions)) {
      ids.set(condition, await rule(condition));
      before.set(condition, await heldBefore(condition));
    }
    await fill();
    const result = mine(await convertMetadataRules(pool));
    for (const [condition, expected] of Object.entries(conditions)) {
      const id = ids.get(condition)!;
      const held = before.get(condition)!;
      expect(held.length, condition).toBeGreaterThan(0);
      if (expected === '') {
        expect(result.not[id]).toBe('not_a_comparison');
        continue;
      }
      expect(result.converted[id], condition).toBe(expected);
      expect(await storedRule(id)).toMatchObject({ match_type: 'field', condition: expected });
      expect(await heldNow(expected), condition).toEqual(held);
      await alone(id, async () => {
        const plan = await planRuleApply(pool, b.budgetId, id);
        expect(plan.changes.map((c) => c.row.id).sort(), condition).toEqual(held);
      });
    }
  });

  test('what it cannot convert stays as it was, keeps working on past rows, and is listed with the reason', async () => {
    await file(-16_000, 'Pix enviado - Davi\n12345678909\nAgência: 0001 / Conta: 777-1', { name: 'Davi', document: '12345678909', agency: '0001', account: '777-1' });
    await file(-17_000, 'Pix enviado - Eva', { name: 'Eva', document: '***.***.**7-25', agency: null, account: null });
    const reasons: Record<string, ConversionReason> = {
      '.description | test("Pix")': 'not_a_comparison',
      '.source == "contabilizei"': 'field_not_kept',
      '.counterparty.document == "31987654321"': 'maybe_phone',
      '.counterparty.document == "***.***.**7-25"': 'value_hidden',
    };
    const ids = new Map<string, string>();
    for (const condition of Object.keys(reasons)) ids.set(condition, await rule(condition));
    // The same digits on the line of a document, on the only rows it held for: proven.
    const proven = await rule('.counterparty.document == "12345678909"');
    await fill();
    const result = mine(await convertMetadataRules(pool));
    expect(result.converted).toEqual({ [proven]: '{"document":"12345678909"}' });
    expect(result.not).toEqual(Object.fromEntries([...ids].map(([condition, id]) => [id, reasons[condition]!])));
    const listed = await listUnconvertedRules(pool, b.budgetId);
    expect(listed.map((r) => [r.condition, r.reason]).sort()).toEqual(Object.entries(reasons).sort());
    expect(listed.find((r) => r.reason === 'maybe_phone')).toMatchObject({ rows: 1 });
    for (const [condition, id] of ids) {
      expect(await storedRule(id)).toMatchObject({ match_type: 'metadata', condition });
      const held = await heldBefore(condition);
      expect(held.length, condition).toBeGreaterThan(0);
      await alone(id, async () => {
        const plan = await planRuleApply(pool, b.budgetId, id);
        expect([...plan.changes.map((c) => c.row.id)].sort(), condition).toEqual(held);
      });
    }
  });

  test('Categorize previews a payee with a rule that was not converted by its rows, also when an old app sends the rule back', async () => {
    const condition = '.paymentData.payer.documentNumber.value | test("^529")';
    const payeeId = await newPayee(b.budgetId, 'Paid');
    await rule(condition, 0, payeeId);
    await fill();
    await convertMetadataRules(pool, { final: true });
    const draft = await withFieldRules(pool, { budget_id: b.budgetId, name: 'Paid', rules: [{ match_type: 'metadata' as const, condition }], include_categorized: true });
    // It is the stored rule, not the field rule its text would make.
    expect(draft.rules).toEqual([{ match_type: 'metadata', condition }]);
    const held = await heldBefore(condition);
    expect(held).toHaveLength(2);
    expect((await groupPreview(pool, draft)).rows.map((r) => r.id).sort()).toEqual(held);
  });

  test('waits for rows whose columns are not filled, says so on a dry run, and changes nothing the second time', async () => {
    const id = await rule('.category == "Groceries"', 7);
    expect(await convertMetadataRules(pool)).toMatchObject({ waiting: 1, converted: [], not_converted: [] });
    expect(await listUnconvertedRules(pool, b.budgetId)).toMatchObject([{ rule_id: id, reason: 'not_checked', rows: null }]);
    await fill();
    expect(mine(await convertMetadataRules(pool, { dryRun: true })).converted).toEqual({ [id]: '{"category":"Groceries"}' });
    expect(await storedRule(id)).toMatchObject({ match_type: 'metadata' });
    expect(mine(await convertMetadataRules(pool)).converted).toEqual({ [id]: '{"category":"Groceries"}' });
    expect(await storedRule(id)).toEqual({ match_type: 'field', condition: '{"category":"Groceries"}', weight: 7 });
    const revision = async () => (await pool.query('SELECT revision FROM budgets WHERE id = $1', [b.budgetId])).rows[0].revision;
    const at = await revision();
    expect(await convertMetadataRules(pool)).toEqual({ converted: [], not_converted: [], waiting: 0, winner_changed: 0, failed: 0 });
    expect(await revision()).toBe(at);
  });

  test('two rules that become the same one: the older converts, the other is listed, and says whose rule it is', async () => {
    const payee = await newPayee(b.budgetId, 'Shop');
    const first = await rule('.category == "Groceries"', 0, payee);
    const same = await rule('"Groceries" == .category', 0, payee);
    const other = await rule('.category == "Groceries" and .category == "Groceries"', -1);
    await fill();
    const result = await convertMetadataRules(pool);
    expect(mine(result)).toEqual({ converted: { [first]: '{"category":"Groceries"}' }, not: { [same]: 'same_rule_exists', [other]: 'same_rule_other_payee' } });
    expect(result.winner_changed).toBe(0);
  });

  test('two payees with one document spelled two ways keep their own rows, now and later', async () => {
    const plain = { ...COMPANY, documentNumber: { value: '11222333000181' } };
    await paid(plain);
    const punctuated = await rule('.paymentData.receiver.documentNumber.value == "11.222.333/0001-81"');
    const digits = await rule('.paymentData.receiver.documentNumber.value == "11222333000181"');
    await fill();
    const before = [await applies(punctuated), await applies(digits)];
    expect(before.map((ids) => ids.length)).toEqual([1, 1]);
    const result = await convertMetadataRules(pool);
    expect(result.winner_changed).toBe(0);
    // As fields the two say the same, so one of them stays an expression; the columns tell the spellings apart for both.
    expect(mine(result)).toEqual({ converted: { [punctuated]: '{"document":"11222333000181","direction":"receiver"}' }, not: { [digits]: 'same_rule_other_payee' } });
    expect([await applies(punctuated), await applies(digits)]).toEqual(before);
  });

  test('two converted rules on one row: the longest expression still wins', async () => {
    const narrow = await rule('.paymentData.receiver.documentNumber.value == "11.222.333/0001-81"');
    const wide = await rule(`.category == "Transfers" and .operationType == ${' '.repeat(80)}"PIX"`);
    await fill();
    const before = [await applies(narrow), await applies(wide)];
    expect(await convertMetadataRules(pool)).toMatchObject({ winner_changed: 0, converted: [{ rule_id: narrow }, { rule_id: wide }] });
    expect([await applies(narrow), await applies(wide)]).toEqual(before);
    expect(before.map((ids) => ids.length)).toEqual([0, 2]);
  });

  test('a rule that matched no stored row converts too, and then decides the rows its expression names', async () => {
    const ids = [await rule('.paymentData.receiver.branchNumber == "3324"'), await rule('.category == "Fuel"')];
    // A guess, and a field rule spelled as an expression, which never held for anything: only a row could show what they mean.
    const guess = await rule('.counterparty.document == "21987654321"');
    const text = await rule('.description | contains("Agência: 0002 / Conta: 888-1")');
    const spelled = await rule('.bank_data.name == "Bia Reis"');
    await fill();
    expect(mine(await convertMetadataRules(pool, { final: true }))).toEqual({
      converted: { [ids[0]!]: '{"branch":"3324","direction":"receiver"}', [ids[1]!]: '{"category":"Fuel"}' },
      not: { [guess]: 'maybe_phone', [text]: 'not_proven', [spelled]: 'not_proven' },
    });
    // Our own side: no other party of the row has that branch.
    const row = await bank(1_000, { paymentData: { payer: FRIEND, receiver: { ...OWN, branchNumber: '3324' } } });
    await fill();
    expect(await applies(ids[0]!)).toEqual([row]);
    expect((await typedRulesReport(pool)).rules.filter((r) => r.budget_id === b.budgetId && r.stored.takes + r.stored.loses > 0)).toEqual([]);
  });

  test('a rule does not start to decide a stored row of another spelling, which nobody decided', async () => {
    const id = await rule('.paymentData.receiver.documentNumber.value == "11.222.333/0001-81"');
    await paid({ name: 'ACME', documentNumber: { value: '11222333000181' } });
    await fill();
    const before = await applies(id);
    const result = await convertMetadataRules(pool, { final: true });
    expect(result.winner_changed).toBe(0);
    expect(mine(result)).toEqual({ converted: { [id]: '{"document":"11222333000181","direction":"receiver"}' }, not: {} });
    expect(await applies(id)).toEqual(before);
  });

  test('between a converted and an unconverted rule the longest expression still wins', async () => {
    const [paidCompany] = await heldBefore('.paymentData.receiver.documentNumber.value == "11.222.333/0001-81"');
    const company = '.paymentData.receiver.documentNumber.value == "11.222.333/0001-81"';
    const short = await rule('.operationType | test("PIX")');
    const converted = await rule(company);
    await fill();
    expect(await convertMetadataRules(pool, { final: true })).toMatchObject({ winner_changed: 0, converted: [{ rule_id: converted }], not_converted: [{ rule_id: short }] });
    const wins = async (id: string) => (await planRuleApply(pool, b.budgetId, id)).changes.some((c) => c.row.id === paidCompany);
    expect([await wins(converted), await wins(short)]).toEqual([true, false]);
    const long = await rule(`.category == "Transfers" and ${' '.repeat(company.length)}(.operationType | test("PIX"))`);
    expect(await convertMetadataRules(pool, { final: true })).toMatchObject({ winner_changed: 0, converted: [] });
    expect([await wins(converted), await wins(long)]).toEqual([false, true]);
  });

  /** Who holds another account of the budget. */
  const connectSecond = async () => {
    second = await newAccount(b.budgetId, 'Second');
    await pool.query("UPDATE accounts SET external_account_id = 'up2' WHERE id = $1", [second]);
    await pool.query(
      `INSERT INTO account_identities (account_id, budget_id, document, document_type, document_source, branch, branch_source, account_number, account_number_source)
       VALUES ($1, $2, '52998224725', 'cpf', 'bank', '1234', 'bank', '98765-4', 'bank')`,
      [second, b.budgetId],
    );
    const { ensureTransferPayee } = await import('./budget/domain/transfer-payees');
    return ensureTransferPayee(pool, b.budgetId, second);
  };
  const SECOND = { documentNumber: { type: 'CPF', value: '529.982.247-25' }, branchNumber: '1234', accountNumber: '98765-4' };

  test('a transfer between two connected accounts: the rule still decides the row in the account itself, before any text rule', async () => {
    const payee = await connectSecond();
    const sent = await bank(-5_000, { paymentData: { payer: OWN, receiver: SECOND } }, 'PIX ENVIADO');
    const received = await bank(5_000, { paymentData: { payer: OWN, receiver: SECOND } }, 'PIX RECEBIDO', second);
    const condition = '.paymentData.receiver.branchNumber == "1234" and .paymentData.receiver.accountNumber == "98765-4"';
    const id = await rule(condition, 0, payee);
    const notPix = (await pool.query("SELECT id FROM transactions WHERE budget_id = $1 AND import_payee_name NOT ILIKE '%PIX%'", [b.budgetId])).rows.map((row) => row.id);
    await pool.query("INSERT INTO payee_renaming_rules (budget_id, payee_id, match_type, condition) VALUES ($1, $2, 'contains', 'PIX')", [b.budgetId, await newPayee(b.budgetId, 'Any')]);
    expect(await heldBefore(condition)).toHaveLength(2);
    await fill();
    const result = await convertMetadataRules(pool, { final: true });
    expect(result).toMatchObject({ winner_changed: 0, not_converted: [], converted: [{ rows_before: 2, rows_after: 2 }] });
    expect(await storedRule(id)).toMatchObject({ match_type: 'field', condition: '{"branch":"1234","account_number":"98765-4","direction":"receiver"}' });
    expect(await heldNow('{"branch":"1234","account_number":"98765-4","direction":"receiver"}')).toEqual([sent]);
    // The text rule wins neither row: the sent one is a hint, the received one keeps its bank text.
    const any = (await pool.query("SELECT id FROM payee_renaming_rules WHERE budget_id = $1 AND match_type = 'contains'", [b.budgetId])).rows[0].id;
    expect(await applies(any)).toEqual((await heldBefore('.')).filter((row) => row !== sent && row !== received && !notPix.includes(row)));
  });

  /** What became of each rule: its rows before and after, or the reason it is listed with. */
  const outcomes = async () => {
    const { converted, not_converted } = await convertMetadataRules(pool, { final: true });
    const listed = new Map((await listUnconvertedRules(pool, b.budgetId)).map((r) => [r.rule_id, r.reason]));
    expect(not_converted.map((r) => listed.get(r.rule_id))).toEqual(not_converted.map((r) => r.reason!));
    return Object.fromEntries([...converted.map((r) => [r.rule_id, [r.rows_before, r.rows_after]]), ...not_converted.map((r) => [r.rule_id, r.reason])]);
  };
  const cpf = (value: string) => ({ documentNumber: { value } });

  test('the same party written another way does not refuse a rule while another rule keeps those rows', async () => {
    // Every other spelling below is a row this rule wins, before and after.
    await pool.query("INSERT INTO payee_renaming_rules (budget_id, payee_id, match_type, condition, weight) VALUES ($1, $2, 'contains', 'Pix', 9)", [b.budgetId, await newPayee(b.budgetId, 'Pix')]);
    const { documentNumber: _document, ...account } = COMPANY;
    await paid({ ...account, branchNumber: '1', accountNumber: '31132424' });
    await paid({ name: 'ACME', ...cpf('11222333000181') });
    await paid({ name: 'Ana Dias', routingNumber: '260', ...cpf('123.555.888-35') });
    await paid({ name: 'ANA  DIAS', routingNumber: '260', ...cpf('***.555.888-**') });
    await file(-1_000, 'Pix enviado - Davi\nAgência: 0001 / Conta: 777-1', { name: 'Davi', document: null, agency: '0001', account: '777-1' });
    // Stored without the parsed party, and without any JSON at all: the text names the same account.
    await file(-1_000, 'Pix enviado - Davi\nAgência: 0001 / Conta: 777-1', null);
    await insert(-1_000, 'Pix enviado - Davi Agência: 0001 / Conta: 777-1', `YNAB:-1000:2026-12-01:x:${++seq}`, null);
    const expected = {
      [await rule('.paymentData.receiver.branchNumber == "0001" and .paymentData.receiver.accountNumber == "03113242-4"')]: [1, 1],
      [await rule('.paymentData.receiver.documentNumber.value == "11.222.333/0001-81"')]: [1, 1],
      [await rule('.paymentData.receiver.documentNumber.value == "123.555.888-35"')]: [1, 1],
      [await rule('.counterparty.agency == "0001" and .counterparty.account == "777-1"')]: [1, 1],
    };
    await fill();
    expect(await outcomes()).toEqual(expected);
  });

  test('another party that only looks the same is no reason: its rows stay out as they did', async () => {
    const joao = { name: 'JOAO SILVA', branchNumber: '0001', accountNumber: '12345-6', routingNumber: '260' };
    await paid(joao);
    await paid({ ...joao, name: null, routingNumber: '077', accountNumber: '123456' });
    await paid({ name: 'BIA', ...cpf('***.555.888-**') });
    await paid({ name: 'CARLOS', ...cpf('987.555.888-10') });
    await paid({ name: 'Rui', branchNumber: '0002', accountNumber: '98765-4', ...cpf('111.444.777-35') });
    await paid({ name: 'Rui', branchNumber: '0002', accountNumber: '987654', ...cpf('529.982.000-00') });
    // The bank of one of the two is not known.
    await paid({ branchNumber: '0003', accountNumber: '4444-4', routingNumber: '260' });
    await paid({ branchNumber: '0003', accountNumber: '44444' });
    // Nothing the old rule held for, so nothing says whose spelling this is.
    await paid({ branchNumber: '0004', accountNumber: '55555' });
    const rules = [
      await rule('.paymentData.receiver.accountNumber == "12345-6"'),
      await rule('.paymentData.receiver.branchNumber == "0001" and .paymentData.receiver.accountNumber == "12345-6"'),
      await rule('.paymentData.receiver.documentNumber.value == "***.555.888-**"'),
      await rule('.paymentData.receiver.branchNumber == "0002" and .paymentData.receiver.accountNumber == "98765-4"'),
      await rule('.paymentData.receiver.branchNumber == "0003" and .paymentData.receiver.accountNumber == "4444-4"'),
      await rule('.paymentData.receiver.branchNumber == "0004" and .paymentData.receiver.accountNumber == "5555-5"'),
    ];
    await fill();
    expect(await outcomes()).toEqual(Object.fromEntries(rules.map((id, i) => [id, i < 5 ? [1, 1] : [0, 0]])));
  });

  test("a rule on the person's own document keeps every row, received and sent", async () => {
    const receiver = '.paymentData.receiver.documentNumber.value == "529.982.247-25"';
    const got = (payer?: Record<string, unknown>) => bank(1_000, { paymentData: { ...(payer ? { payer } : {}), receiver: OWN } });
    for (const n of [1, 2, 3, 4, 5]) await got({ name: `Client ${n}`, ...cpf(`111.444.77${n}-35`) });
    // One transfer to another account of the person: the one row a field rule would keep.
    await paid({ ...cpf('529.982.247-25'), branchNumber: '1234', accountNumber: '98765-4' });
    const income = await rule(receiver);
    // On a transfer payee it hinted that account on every row received, not only on the account's own.
    const hint = await rule(`${receiver} and .paymentData.receiver.branchNumber == "0001"`, 0, await connectSecond());
    // No payer at all: still our own side.
    await got();
    await fill();
    expect(await outcomes()).toEqual({ [income]: [8, 8], [hint]: [7, 7] });
  });

  test('an account number without a branch does not start taking the same number at another branch', async () => {
    await file(-1_000, 'Pix enviado - Davi\nAgência: 0001 / Conta: 00777-1', { name: 'Davi', document: null, agency: '0001', account: '00777-1' });
    await file(-1_000, 'Pix enviado - Eva\nAgência: 4321 / Conta: 777-1', { name: 'Eva', document: null, agency: '4321', account: '777-1' });
    const id = await rule('.counterparty.account == "00777-1"');
    await fill();
    const before = await applies(id);
    expect(before).toHaveLength(1);
    expect(await outcomes()).toEqual({ [id]: [1, 1] });
    expect(await applies(id)).toEqual(before);
  });

  test('a rule keeps rows whose other party the app cannot tell (holder unknown, or a joint account)', async () => {
    const joint = { ...cpf('111.444.777-35'), branchNumber: '0001' };
    for (const _ of [1, 2, 3, 4]) await bank(-1_000, { paymentData: { payer: joint, receiver: { ...FRIEND, accountNumber: '4444-4' } } });
    // Some rows it would keep do not make up for the ones it would lose.
    await paid({ ...FRIEND, accountNumber: '4444-4' });
    second = await newAccount(b.budgetId, 'No holder');
    await pool.query("UPDATE accounts SET external_account_id = 'up2' WHERE id = $1", [second]);
    await bank(1_000, { paymentData: { payer: { branchNumber: '7777', accountNumber: '5555-5' } } }, 'Pix', second);
    const jointRule = await rule('.paymentData.receiver.branchNumber == "9395" and .paymentData.receiver.accountNumber == "4444-4"');
    const unknown = await rule('.paymentData.payer.branchNumber == "7777" and .paymentData.payer.accountNumber == "5555-5"');
    await fill();
    expect(await outcomes()).toEqual({ [jointRule]: [5, 5], [unknown]: [1, 1] });
  });

  test('before the backfill has stored both sides of a payment, they are read as it will store them', async () => {
    const id = await rule('.paymentData.receiver.documentNumber.value == "11.222.333/0001-81"');
    await fill();
    await pool.query('DELETE FROM pluggy_transaction_parties WHERE budget_id = $1', [b.budgetId]);
    // No record says the backfill has gone through this budget (another test may have left the one for all).
    await pool.query("DELETE FROM one_time_jobs WHERE name = 'bank-identity-backfill-all-3'");
    expect(await outcomes()).toEqual({ [id]: [1, 1] });
  });

  test('a rule changed or removed while the rows were read is left as the person made it', async () => {
    const edited = await rule('.category == "Groceries"');
    const removed = await rule('.category == "Transfers"');
    await fill();
    const [e, r] = await listMetadataRules(pool, b.budgetId);
    await pool.query("UPDATE payee_renaming_rules SET match_type = 'contains', condition = 'mercado' WHERE id = $1", [edited]);
    await pool.query('DELETE FROM payee_renaming_rules WHERE id = $1', [removed]);
    expect(await rewriteRule(pool, b.budgetId, e!, '{"category":"Groceries"}')).toBe(false);
    expect(await rewriteRule(pool, b.budgetId, r!, '{"category":"Transfers"}')).toBe(false);
    expect(await storedRule(edited)).toMatchObject({ match_type: 'contains', condition: 'mercado' });
    for (const rule of [e!, r!]) await recordConversion(pool, b.budgetId, { ruleId: rule.id, oldCondition: rule.condition, newCondition: null, reason: 'different_rows', rowsBefore: 1, rowsAfter: 0 });
    expect((await pool.query('SELECT 1 FROM rename_rule_conversions WHERE budget_id = $1', [b.budgetId])).rowCount).toBe(0);
  });

  test('the summary says how much and why, and names nobody', async () => {
    await rule('.category == "Groceries"');
    await rule('.merchant.name == "Mercado Azul" or .amount == 0');
    await rule('.counterparty.document == "***.***.**7-25"');
    await fill();
    expect(conversionSummary(await convertMetadataRules(pool, { dryRun: true, final: true }))).toBe(
      '3 old rules: 1 convert, 2 do not (not_a_comparison 1, value_hidden 1), 0 wait for their rows; 2 stay expressions, and converted ones are judged by theirs; winner_changed 0 (stored rows another rule or none would win now; must be 0); 0 budgets failed',
    );
    await convertMetadataRules(pool, { final: true });
    // What blocks deleting the JSON, any time later.
    expect(conversionSummary(await convertMetadataRules(pool, { dryRun: true, final: true }))).toStartWith('2 old rules: 0 convert, 2 do not');
  });

  test('the records that undo a consolidation follow the rule', async () => {
    const id = await rule('.category == "Groceries"');
    const old = '.category == "Groceries"';
    const run = 'xbapRunId01';
    await pool.query('INSERT INTO payee_group_steps (budget_id, run_id, receipt) VALUES ($1, $2, $3)', [
      b.budgetId,
      run,
      { changes: [{ added: [{ id, match_type: 'metadata', condition: old, weight: 0 }], rows: [] }], count: 0 },
    ]);
    await fill();
    await convertMetadataRules(pool);
    const step = await pool.query('SELECT receipt FROM payee_group_steps WHERE run_id = $1', [run]);
    expect(step.rows[0].receipt.changes[0].added[0]).toEqual({ id, match_type: 'field', condition: '{"category":"Groceries"}', weight: 0 });
  });
});
