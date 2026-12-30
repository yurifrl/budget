/** `src/rename-rules.ts report` as the gate for deleting the bank JSON (budget-k3hh): it says "0 differences" only of what it did compare. */
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';

import { NO_BANK_FIELDS } from '@shared/domain/field-rule';
import { backfillStatementRows, differingRules, typedRulesReport, typedRulesSummary } from './budget';
import { createRuleShadow } from './budget/domain/rule-shadow';
import { loadBudgetRules } from './budget/store/rename-rules';
import { cleanupFixtures, newAccount, newBudget, newPayee, newTransaction, type BudgetFixture } from './categorize/testing';
import { recordBackfill } from './connections/backfill-record';
import { pool } from './core/db';
import { dbReady } from './core/test-gate';

const DOCUMENT = '100.277.165-15';
const RECEIVER = `.paymentData.receiver.documentNumber.value == "${DOCUMENT}"`;

describe.skipIf(!dbReady)('the report on the typed columns', () => {
  let b: BudgetFixture;
  let account: string;
  beforeEach(async () => {
    await cleanupFixtures();
    await pool.query('DELETE FROM one_time_jobs');
    b = await newBudget('rule-report');
    account = await newAccount(b.budgetId, 'Bank');
  });
  afterAll(async () => {
    await cleanupFixtures();
    await pool.query('DELETE FROM one_time_jobs');
  });

  const row = async (raw: Record<string, unknown>) =>
    newTransaction({ budgetId: b.budgetId, accountId: account, date: '2026-12-01', amount: -1000, payeeId: await newPayee(b.budgetId, 'Someone'), rawPayload: { description: 'Pix', ...raw } });
  const rule = async (condition: string, payee: string) =>
    (await pool.query<{ id: string }>("INSERT INTO payee_renaming_rules (budget_id, payee_id, match_type, condition) VALUES ($1, $2, 'metadata', $3) RETURNING id", [b.budgetId, payee, condition])).rows[0]!.id;
  /** The transfer payee of an account that is closed. */
  const closed = async () => {
    const [gone, payee] = [await newAccount(b.budgetId, 'Closed'), await newPayee(b.budgetId, 'Transfer : Closed')];
    await pool.query('UPDATE accounts SET closed = true WHERE id = $1', [gone]);
    await pool.query('UPDATE payees SET transfer_account_id = $2 WHERE id = $1', [payee, gone]);
    return payee;
  };
  const reported = async () => {
    const all = await typedRulesReport(pool);
    const mine = <T extends { budget_id: string }>(of: T[]) => of.filter((entry) => entry.budget_id === b.budgetId);
    return { ...all, rules: mine(all.rules), moved_rows: mine(all.moved_rows), waiting: mine(all.waiting), unfilled: all.unfilled.filter((id) => id === b.budgetId) };
  };

  test('a row whose columns are not filled is not compared, and the budget is named until its backfill is on record', async () => {
    const id = await row({ paymentData: { receiver: { documentNumber: { value: DOCUMENT } } } });
    const byDocument = await rule(RECEIVER, await newPayee(b.budgetId, 'Ana'));
    await pool.query('UPDATE pluggy_transaction_parties SET sent_document = NULL WHERE transaction_id = $1', [id]);

    const early = await reported();
    expect(early).toMatchObject({ rows: 0, waiting: [{ transaction_id: id }], unfilled: [b.budgetId], rules: [{ stored: { held: 0, takes: 0, loses: 0 } }] });
    expect(typedRulesSummary(early).join('\n')).not.toContain('0 differences');
    expect(typedRulesSummary(early).join('\n')).toContain(b.budgetId);

    // Filled, and not on record yet: the row is compared, the budget still counts as not filled.
    await pool.query('UPDATE pluggy_transaction_parties SET sent_document = $2 WHERE transaction_id = $1', [id, DOCUMENT]);
    const filled = await reported();
    expect(filled).toMatchObject({ rows: 1, waiting: [], unfilled: [b.budgetId], rules: [{ stored: { held: 1, takes: 0, loses: 0 } }] });
    expect(typedRulesSummary(filled).join('\n')).not.toContain('0 differences');

    await recordBackfill(pool, b.budgetId);
    const done = await reported();
    expect(done).toMatchObject({ rows: 1, waiting: [], unfilled: [] });
    expect(typedRulesSummary(done)[0]).toEndWith(': 0 differences');

    // On record nothing will fill it any more: that is a difference.
    await pool.query('UPDATE pluggy_transaction_parties SET sent_document = NULL WHERE transaction_id = $1', [id]);
    const lost = await reported();
    expect(lost).toMatchObject({ waiting: [] });
    expect(differingRules(lost).map((r) => [r.rule_id, r.stored.loses])).toEqual([[byDocument, 1]]);
  });

  test('a file row the statement backfill has still to complete is not compared either', async () => {
    const id = await newTransaction({ budgetId: b.budgetId, accountId: account, date: '2026-12-01', amount: -1000, payeeId: await newPayee(b.budgetId, 'Someone') });
    await pool.query('UPDATE transactions SET import_id = $2, metadata = $3 WHERE id = $1', [id, 'file:1', { source: 'contabilizei', counterparty: { document: DOCUMENT } }]);
    await rule(`.counterparty.document == "${DOCUMENT}"`, await newPayee(b.budgetId, 'Ana'));
    await pool.query("INSERT INTO statement_rows (transaction_id, budget_id, source) VALUES ($1, $2, 'contabilizei')", [id, b.budgetId]);
    const early = await reported();
    expect(early).toMatchObject({ rows: 0, waiting: [{ transaction_id: id }], unfilled: [] });
    expect(typedRulesSummary(early).join('\n')).not.toContain('0 differences');
    await pool.query('UPDATE statement_rows SET counterparty_document = $2 WHERE transaction_id = $1', [id, DOCUMENT]);
    expect(typedRulesSummary(await reported())[0]).toEndWith(': 0 differences');
  });

  test('a file row with nothing the backfill could write does not wait for it', async () => {
    const payee = await newPayee(b.budgetId, 'Someone');
    for (const [i, counterparty] of [{ account: 999 }, { name: ['Ana'], document: { value: DOCUMENT } }, { name: ' \u00a0\ufeff' }, ['Ana'], 'Ana'].entries()) {
      const id = await newTransaction({ budgetId: b.budgetId, accountId: account, date: '2026-12-01', amount: -1000, payeeId: payee });
      await pool.query('UPDATE transactions SET import_id = $2, metadata = $3 WHERE id = $1', [id, `file:${i}`, { source: 'contabilizei', counterparty }]);
    }
    await rule('.category == "Food"', payee);
    await backfillStatementRows(pool);
    expect(await backfillStatementRows(pool)).toMatchObject({ rows: 0, failed: 0 });
    expect(await reported()).toMatchObject({ rows: 5, waiting: [] });
  });

  test('a rule of a closed account is compared and counted, and still wins no row', async () => {
    await row({ note: 'x', paymentData: { receiver: { documentNumber: { value: DOCUMENT } } } });
    await recordBackfill(pool, b.budgetId);
    const id = await rule('.note == "x"', await closed());
    const report = await reported();
    expect(report.rules).toMatchObject([{ rule_id: id, unanswered: 'field_not_kept', stored: { held: 1, loses: 1, other_payee: 0 } }]);
    expect(report.moved_rows).toEqual([]);
    expect(typedRulesSummary(report)[0]).toContain('1 rules differ');
    expect(typedRulesSummary(report)[1]).toStartWith('1 of these rules cannot be answered by the columns');
  });

  test('a rule has met a later row only when it held for one', async () => {
    const [met, unmet, gone] = [await rule('.category == "Food"', await newPayee(b.budgetId, 'Bar')), await rule('.category == "Fuel"', await newPayee(b.budgetId, 'Gas')), await rule('"Food" == .category', await closed())];
    const shadow = createRuleShadow(b.budgetId);
    const kept = { description: null, category: 'Food', operationType: null, paymentData: { paymentMethod: null, payer: null, receiver: null }, merchant: { name: null, cnpj: null }, counterparty: null };
    shadow.see(await loadBudgetRules(pool, b.budgetId), 'Pix', { bank_fields: NO_BANK_FIELDS, metadata: { category: 'Food' }, kept });
    await shadow.save(pool);
    const report = await reported();
    expect(Object.fromEntries(report.rules.map((r) => [r.rule_id, r.since?.held]))).toEqual({ [met]: 1, [unmet]: 0, [gone]: 1 });
    expect(typedRulesSummary(report)[1]).toEndWith('1 have held for no later row');
  });
});
