/**
 * Stored `metadata` rules becoming field rules (budget-xbap), on Postgres: a converted rule holds for exactly the rows its
 * expression held for, in the apply preview too; every other rule is left as it was and listed with the reason.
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
import { listUnconvertedRules } from './budget/store/rule-conversion';
import { planRuleApply } from './budget/domain/rename-apply';
import { convertMetadataRules, type ConversionResult } from './budget/domain/rule-conversion';
import { backfillStatementRows } from './budget/domain/statement-backfill';

const OWN = { documentNumber: { type: 'CPF', value: '529.982.247-25' }, branchNumber: '0001', accountNumber: '555-1' };
const COMPANY = { name: 'ACME LTDA', documentNumber: { type: 'CNPJ', value: '11.222.333/0001-81' }, branchNumber: '0001', accountNumber: '03113242-4' };
const FRIEND = { name: 'Bia Reis', documentNumber: { type: 'CPF', value: '***.444.777-**' }, branchNumber: '9395', accountNumber: '10946-6' };

describe.skipIf(!dbReady)('converting metadata rules', () => {
  let b: BudgetFixture;
  let account: string;
  let seq = 0;

  async function insert(amount: number, text: string, importId: string, metadata: unknown): Promise<string> {
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO transactions (budget_id, account_id, date, amount, cleared, approved, repeat, deleted, import_id, import_payee_name, import_payee_name_original, metadata)
       VALUES ($1, $2, '2026-12-01', $3, 'cleared', false, 'never', false, $4, $5, $5, $6) RETURNING id`,
      [b.budgetId, account, amount, importId, text, metadata === null ? null : JSON.stringify(metadata)],
    );
    return rows[0]!.id;
  }
  /** A row as an older version stored it: the JSON only. */
  async function bank(amount: number, raw: Record<string, unknown>, text = 'Pix'): Promise<string> {
    const n = ++seq;
    const id = await insert(amount, text, `pluggy:${n}`, null);
    await pool.query(
      `INSERT INTO connection_transactions (transaction_id, budget_id, provider, external_transaction_id, last_synced_payload, blocked, raw_payload)
       VALUES ($1, $2, 'pluggy', $3, $4, false, $5)`,
      [id, b.budgetId, `x${n}`, JSON.stringify({ date: '2026-12-01', amount, memo: '', payee: '' }), JSON.stringify({ accountId: 'up', description: text, ...raw })],
    );
    return id;
  }
  const file = (amount: number, description: string, counterparty: Record<string, string | null>) =>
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
      // Alone in the budget, so no other rule wins its rows.
      const others = await pool.query<{ id: string }>('UPDATE payees SET deleted = true WHERE budget_id = $1 AND id <> (SELECT payee_id FROM payee_renaming_rules WHERE id = $2) RETURNING id', [b.budgetId, id]);
      const plan = await planRuleApply(pool, b.budgetId, id);
      expect(plan.changes.map((c) => c.row.id).sort(), condition).toEqual(held);
      await pool.query('UPDATE payees SET deleted = false WHERE id = ANY($1)', [others.rows.map((r) => r.id)]);
    }
  });

  test('what it cannot convert stays as it was, never fires, and is listed with the reason', async () => {
    await file(-16_000, 'Pix enviado - Davi\n12345678909\nAgência: 0001 / Conta: 777-1', { name: 'Davi', document: '12345678909', agency: '0001', account: '777-1' });
    const reasons: Record<string, ConversionReason> = {
      '.description | test("Pix")': 'not_a_comparison',
      '.columns["Valor"] == "10"': 'field_not_kept',
      '.counterparty.document == "31987654321"': 'maybe_phone',
      // Our own side: the typed columns say who the other one is.
      '.paymentData.receiver.documentNumber.value == "529.982.247-25"': 'different_rows',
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
      expect((await planRuleApply(pool, b.budgetId, id)).changes).toEqual([]);
    }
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

  test('two rules that become the same one: the older converts, the other is listed', async () => {
    const first = await rule('.category == "Groceries"');
    const second = await rule('.category == "Groceries" and .category == "Groceries"');
    const third = await rule('"Groceries" == .category');
    await fill();
    const result = mine(await convertMetadataRules(pool));
    expect(result.converted[first]).toBe('{"category":"Groceries"}');
    // Kept to its source, it is still a rule of its own; a third has nowhere left to go.
    expect(result.converted[second]).toBe('{"category":"Groceries","source":"bank"}');
    expect(result.not[third]).toBe('same_rule_exists');
  });

  test('counts the rows another payee wins now', async () => {
    // The longer expression used to win; the rule with more to go by wins now.
    await rule(`.paymentData.receiver.documentNumber.value == ${' '.repeat(80)}"11.222.333/0001-81"`);
    await rule('.category == "Transfers" and .operationType == "PIX"');
    await fill();
    expect((await convertMetadataRules(pool)).winner_changed).toBe(1);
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
