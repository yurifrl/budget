/**
 * DB tests for budget_payees_merge_many / undo / history (budget-haib): one
 * merge implementation re-pointing every payee reference, the renamed names
 * becoming `is` rules, the standing answer rule, sync shadows, and undo.
 */

import { fillBankColumns } from '../../connections/testing';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { Pool } from 'pg';

import {
  payeesMerge,
  payeesMergeHistory,
  payeesMergeMany,
  payeesMergeUndo,
} from '@shared/contracts/budget/payees';
import { newId } from '@shared/id';
import type { IdentityUser } from '../../user';

// Static imports cannot work here: ../db.ts throws at module load when
// DATABASE_URL is unset, and everything below (pool, the route module)
// transitively requires it. Dynamic import inside try/catch keeps `bun test`
// green for DB-less environments, matching transactions.test.ts.
let pool: Pool | null = null;
let dbReady = false;

try {
  const db = await import('../../core/db');
  pool = db.pool;
  await pool.query('SELECT 1');
  const schema = await pool.query<{ t: string | null }>(
    "select to_regclass('public.payee_merges')::text as t",
  );
  dbReady = schema.rows[0]?.t != null;
} catch {
  pool = null;
  dbReady = false;
}

const routeApp = (await import('./payees')).default;
const app = new (await import('hono')).Hono();
app.onError((await import('../../core/validate')).httpOnError);
const { makeOpCaller } = await import('../../core/test-op');

const testUserId = newId();
const testUser: IdentityUser = {
  id: testUserId,
  email: 'payees-merge-test@syscd.local',
  googleSub: null,
  role: 'user',
  status: 'active',
};
app.use('*', (c, next) => {
  c.set('user', testUser);
  return next();
});
app.route('/payees', routeApp);

const op = makeOpCaller(app, [payeesMerge, payeesMergeMany, payeesMergeUndo, payeesMergeHistory]);

const budgetId = newId();
const otherBudgetId = newId();
const otherUserId = newId();
const accountId = newId();
const groupId = newId();
const categoryId = newId();
const otherCategoryId = newId();

async function seedPayee(
  name: string,
  cols: { defaultCategoryId?: string; transferAccountId?: string } = {},
): Promise<string> {
  const id = newId();
  await pool!.query(
    `INSERT INTO payees (id, budget_id, name, default_category_id, transfer_account_id)
     VALUES ($1, $2, $3, $4, $5)`,
    [id, budgetId, name, cols.defaultCategoryId ?? null, cols.transferAccountId ?? null],
  );
  return id;
}

async function seedTxn(payeeId: string, opts: { deleted?: boolean; amount?: number } = {}): Promise<string> {
  const id = newId();
  await pool!.query(
    `INSERT INTO transactions (id, budget_id, account_id, date, amount, payee_id, cleared, deleted)
     VALUES ($1, $2, $3, '2025-06-01', $4, $5, 'cleared', $6)`,
    [id, budgetId, accountId, opts.amount ?? -1000, payeeId, opts.deleted ?? false],
  );
  return id;
}

async function payeeRow(id: string) {
  const r = await pool!.query<{
    name: string;
    deleted: boolean;
    default_category_id: string | null;
    transfer_rule: string | null;
    transfer_rule_account_id: string | null;
  }>(
    'SELECT name, deleted, default_category_id, transfer_rule, transfer_rule_account_id FROM payees WHERE id = $1',
    [id],
  );
  return r.rows[0]!;
}

beforeAll(async () => {
  if (!dbReady || !pool) return;
  await (await import('../../core/migrate')).runMigrations();
  await pool.query(
    `INSERT INTO public.users (id, google_sub, email, role, status)
     VALUES ($1, null, $2, 'user', 'active')`,
    [testUserId, testUser.email],
  );
  await pool.query('INSERT INTO public.users (id, google_sub, email, role, status) VALUES ($1, null, $2, \'user\', \'active\')', [
    otherUserId,
    'payees-merge-other@syscd.local',
  ]);
  await pool.query('INSERT INTO budgets (id, name, owner_user_id) VALUES ($1, $2, $3)', [
    budgetId,
    'payees-merge-test',
    testUserId,
  ]);
  await pool.query('INSERT INTO budgets (id, name, owner_user_id) VALUES ($1, $2, $3)', [
    otherBudgetId,
    'payees-merge-other',
    otherUserId,
  ]);
  await pool.query(
    `INSERT INTO accounts (id, budget_id, name, type, account_group)
     VALUES ($1, $2, 'Merge Checking', 'checking', 'CASH')`,
    [accountId, budgetId],
  );
  await pool.query('INSERT INTO category_groups (id, budget_id, name) VALUES ($1, $2, $3)', [
    groupId,
    budgetId,
    'Merge Group',
  ]);
  await pool.query('INSERT INTO categories (id, budget_id, group_id, name) VALUES ($1, $2, $3, $4)', [
    categoryId,
    budgetId,
    groupId,
    'Merge Category',
  ]);
  await pool.query('INSERT INTO categories (id, budget_id, group_id, name) VALUES ($1, $2, $3, $4)', [
    otherCategoryId,
    budgetId,
    groupId,
    'Other Category',
  ]);
});

afterAll(async () => {
  if (!dbReady || !pool) return;
  await pool.query('DELETE FROM budgets WHERE id = ANY($1)', [[budgetId, otherBudgetId]]);
  await pool.query('DELETE FROM public.users WHERE id = ANY($1)', [[testUserId, otherUserId]]);
});

describe('payee merge DB', () => {
  test('merges several payees into one with every reference, rules, shadow, answer and history', async () => {
    if (!dbReady || !pool) return;
    const target = await seedPayee('Merge Target');
    const srcA = await seedPayee('Old Source A', { defaultCategoryId: categoryId });
    const srcB = await seedPayee('Old Source B');

    const liveA = await seedTxn(srcA, { amount: -100 });
    const deletedA = await seedTxn(srcA, { amount: -200, deleted: true });
    const liveB = await seedTxn(srcB, { amount: -300 });
    const liveTarget = await seedTxn(target, { amount: -400 });

    // Sync shadow for a live synced source row: payee must follow the merge.
    await pool.query(
      `INSERT INTO connection_transactions (transaction_id, provider, external_transaction_id, last_synced_payload, budget_id)
       VALUES ($1, 'test', 'ext-1', '{"payee":"Old Source A"}'::jsonb, $2)`,
      [liveA, budgetId],
    );
    await fillBankColumns(pool, [liveA]);

    const subId = newId();
    await pool.query(
      'INSERT INTO subtransactions (id, budget_id, transaction_id, amount, payee_id) VALUES ($1, $2, $3, -50, $4)',
      [subId, budgetId, liveA, srcA],
    );
    const schedId = newId();
    await pool.query(
      `INSERT INTO scheduled_transactions (id, budget_id, account_id, date_first, date_next, frequency, amount, payee_id)
       VALUES ($1, $2, $3, '2026-01-01', '2026-02-01', 'monthly', -500, $4)`,
      [schedId, budgetId, accountId, srcA],
    );
    const schedSubId = newId();
    await pool.query(
      `INSERT INTO scheduled_subtransactions (id, budget_id, scheduled_transaction_id, amount, payee_id)
       VALUES ($1, $2, $3, -60, $4)`,
      [schedSubId, budgetId, schedId, srcA],
    );
    const repeatId = newId();
    await pool.query(
      `INSERT INTO txn_repeat_rules (id, budget_id, account_id, payee_id, amount, frequency, next_due_date)
       VALUES ($1, $2, $3, $4, -700, 'monthly', '2026-03-01')`,
      [repeatId, budgetId, accountId, srcA],
    );
    const locId = newId();
    await pool.query(
      `INSERT INTO payee_locations (id, budget_id, payee_id, latitude, longitude)
       VALUES ($1, $2, $3, '1.0', '2.0')`,
      [locId, budgetId, srcA],
    );
    const assignId = newId();
    await pool.query(
      'INSERT INTO transfer_assignments (id, budget_id, account_id, payee_id) VALUES ($1, $2, $3, $4)',
      [assignId, budgetId, accountId, srcA],
    );
    await pool.query(
      `INSERT INTO transfer_payee_former_names (budget_id, payee_id, name) VALUES ($1, $2, 'Former Src')`,
      [budgetId, srcA],
    );
    const sourceRuleId = newId();
    await pool.query(
      `INSERT INTO payee_renaming_rules (id, budget_id, payee_id, match_type, condition)
       VALUES ($1, $2, $3, 'contains', 'STARBUCKS')`,
      [sourceRuleId, budgetId, srcA],
    );

    const res = await op('budget_payees_merge_many', {
      budget_id: budgetId,
      source_ids: [srcA, srcB],
      target_id: target,
      name: 'Merged Target',
    });
    expect(res.status).toBe(200);
    expect(res.json.merge_id).toBeTruthy();
    expect(res.json.target_id).toBe(target);
    expect(res.json.target_name).toBe('Merged Target');
    expect(res.json.merged_transactions).toBe(2);
    expect(res.json.merged_deleted_transactions).toBe(1);
    expect(res.json.answer).toEqual({
      outcome: 'adopted',
      answer: { kind: 'category', category_id: categoryId },
      conflict: false,
    });
    expect(res.json.rules_moved).toBe(1);
    expect(res.json.rules_created).toBe(3);
    expect(new Set(res.json.rule_conditions)).toEqual(
      new Set(['Old Source A', 'Old Source B', 'Merge Target']),
    );

    // Target renamed, sources soft-deleted with their names gone, answer written.
    const targetRow = await payeeRow(target);
    expect(targetRow.name).toBe('Merged Target');
    expect(targetRow.default_category_id).toBe(categoryId);
    expect((await payeeRow(srcA)).deleted).toBe(true);
    expect((await payeeRow(srcB)).deleted).toBe(true);
    expect((await payeeRow(srcA)).name).not.toBe('Old Source A');

    // Every transaction (live and deleted) now points at target; untouched target txn stays.
    const txnPayees = await pool.query<{ id: string; payee_id: string }>(
      'SELECT id, payee_id FROM transactions WHERE id = ANY($1::text[]) ORDER BY id',
      [[liveA, deletedA, liveB, liveTarget]],
    );
    for (const row of txnPayees.rows) expect(row.payee_id).toBe(target);

    // Sync shadow followed the live row.
    const shadow = await pool.query<{ payee: string }>(
      "SELECT last_synced_payload->>'payee' AS payee FROM connection_transactions WHERE transaction_id = $1",
      [liveA],
    );
    expect(shadow.rows[0]!.payee).toBe('Merged Target');

    // Every related table moved.
    expect(
      (await pool.query('SELECT payee_id FROM subtransactions WHERE id = $1', [subId])).rows[0]!.payee_id,
    ).toBe(target);
    expect(
      (await pool.query('SELECT payee_id FROM scheduled_transactions WHERE id = $1', [schedId])).rows[0]!.payee_id,
    ).toBe(target);
    expect(
      (await pool.query('SELECT payee_id FROM scheduled_subtransactions WHERE id = $1', [schedSubId])).rows[0]!
        .payee_id,
    ).toBe(target);
    expect(
      (await pool.query('SELECT payee_id FROM txn_repeat_rules WHERE id = $1', [repeatId])).rows[0]!.payee_id,
    ).toBe(target);
    expect(
      (await pool.query('SELECT payee_id FROM payee_locations WHERE id = $1', [locId])).rows[0]!.payee_id,
    ).toBe(target);
    expect(
      (await pool.query('SELECT payee_id FROM transfer_assignments WHERE id = $1', [assignId])).rows[0]!
        .payee_id,
    ).toBe(target);
    expect(
      (
        await pool.query('SELECT payee_id FROM transfer_payee_former_names WHERE name = $1', ['Former Src'])
      ).rows[0]!.payee_id,
    ).toBe(target);

    // Source rule moved; `is` rules on target make old names resolve to target.
    expect(
      (await pool.query('SELECT payee_id FROM payee_renaming_rules WHERE id = $1', [sourceRuleId])).rows[0]!
        .payee_id,
    ).toBe(target);
    const isRules = await pool.query<{ condition: string }>(
      "SELECT condition FROM payee_renaming_rules WHERE budget_id = $1 AND payee_id = $2 AND match_type = 'is' ORDER BY condition",
      [budgetId, target],
    );
    expect(isRules.rows.map((r) => r.condition)).toEqual(['Merge Target', 'Old Source A', 'Old Source B']);

    // A future row with a merged name resolves to the kept payee (not the tombstoned source).
    const client = await pool.connect();
    try {
      const { resolvePayeeId } = await import('../domain/transactions');
      expect(await resolvePayeeId(client, budgetId, 'Old Source A')).toBe(target);
      expect(await resolvePayeeId(client, budgetId, 'Old Source B')).toBe(target);
    } finally {
      client.release();
    }

    // History lists the merge.
    const hist = await op('budget_payees_merge_history', { budget_id: budgetId });
    expect(hist.status).toBe(200);
    const row = hist.json.merges.find((m: { merge_id: string }) => m.merge_id === res.json.merge_id);
    expect(row).toBeTruthy();
    expect(row.target_name).toBe('Merged Target');
    expect(row.sources.map((s: { id: string }) => s.id).sort()).toEqual([srcA, srcB].sort());

    // Undo restores everything.
    const undo = await op('budget_payees_merge_undo', {
      budget_id: budgetId,
      merge_id: res.json.merge_id,
    });
    expect(undo.status).toBe(200);
    expect(undo.json.restored_payees).toBe(2);
    expect(undo.json.restored_transactions).toBe(3);
    expect(undo.json.skipped).toEqual([]);

    expect(await payeeRow(target)).toMatchObject({
      name: 'Merge Target',
      default_category_id: null,
    });
    expect(await payeeRow(srcA)).toMatchObject({ name: 'Old Source A', deleted: false });
    expect(await payeeRow(srcB)).toMatchObject({ name: 'Old Source B', deleted: false });

    const txnAfter = await pool.query<{ id: string; payee_id: string }>(
      'SELECT id, payee_id FROM transactions WHERE id = ANY($1::text[])',
      [[liveA, deletedA, liveB, liveTarget]],
    );
    const byId = new Map(txnAfter.rows.map((r) => [r.id, r.payee_id]));
    expect(byId.get(liveA)).toBe(srcA);
    expect(byId.get(deletedA)).toBe(srcA);
    expect(byId.get(liveB)).toBe(srcB);
    expect(byId.get(liveTarget)).toBe(target);

    const shadowAfter = await pool.query<{ payee: string }>(
      "SELECT last_synced_payload->>'payee' AS payee FROM connection_transactions WHERE transaction_id = $1",
      [liveA],
    );
    expect(shadowAfter.rows[0]!.payee).toBe('Old Source A');

    for (const [table, id] of [
      ['subtransactions', subId],
      ['scheduled_transactions', schedId],
      ['scheduled_subtransactions', schedSubId],
      ['txn_repeat_rules', repeatId],
      ['payee_locations', locId],
      ['transfer_assignments', assignId],
    ] as const) {
      const r = await pool.query<{ payee_id: string }>(`SELECT payee_id FROM ${table} WHERE id = $1`, [id]);
      expect(r.rows[0]!.payee_id, table).toBe(srcA);
    }
    expect(
      (
        await pool.query('SELECT payee_id FROM transfer_payee_former_names WHERE name = $1', ['Former Src'])
      ).rows[0]!.payee_id,
    ).toBe(srcA);
    expect(
      (await pool.query('SELECT payee_id FROM payee_renaming_rules WHERE id = $1', [sourceRuleId])).rows[0]!
        .payee_id,
    ).toBe(srcA);
    const remainingIs = await pool.query(
      "SELECT id FROM payee_renaming_rules WHERE budget_id = $1 AND payee_id = $2 AND match_type = 'is'",
      [budgetId, target],
    );
    expect(remainingIs.rows.length).toBe(0);
  });

  test('conflicting source answers keep the target answer and report the conflict', async () => {
    if (!dbReady || !pool) return;
    const target = await seedPayee('Conflict Target', { defaultCategoryId: otherCategoryId });
    const srcA = await seedPayee('Conflict A', { defaultCategoryId: categoryId });
    const srcB = await seedPayee('Conflict B', { defaultCategoryId: otherCategoryId });

    const res = await op('budget_payees_merge_many', {
      budget_id: budgetId,
      source_ids: [srcA, srcB],
      target_id: target,
    });
    expect(res.status).toBe(200);
    expect(res.json.answer).toEqual({
      outcome: 'conflict',
      answer: { kind: 'category', category_id: otherCategoryId },
      conflict: true,
    });
    expect((await payeeRow(target)).default_category_id).toBe(otherCategoryId);
  });

  test('guards: transfer payee, self merge, foreign id', async () => {
    if (!dbReady || !pool) return;
    const target = await seedPayee('Guard Target');
    const transfer = await seedPayee('Transfer : Merge Checking', { transferAccountId: accountId });

    const self = await op('budget_payees_merge_many', {
      budget_id: budgetId,
      source_ids: [target],
      target_id: target,
    });
    expect(self.status).toBe(400);

    const transferMerge = await op('budget_payees_merge_many', {
      budget_id: budgetId,
      source_ids: [transfer],
      target_id: target,
    });
    expect(transferMerge.status).toBe(409);

    const otherPayee = newId();
    await pool.query("INSERT INTO payees (id, budget_id, name) VALUES ($1, $2, 'Other Budget Payee')", [
      otherPayee,
      otherBudgetId,
    ]);
    const foreign = await op('budget_payees_merge_many', {
      budget_id: budgetId,
      source_ids: [otherPayee],
      target_id: target,
    });
    expect(foreign.status).toBe(404);

    // The old single-payee merge runs the same implementation.
    const singleSrc = await seedPayee('Single Src');
    const single = await op('budget_payees_merge', {
      id: singleSrc,
      budget_id: budgetId,
      target_id: target,
    });
    expect(single.status).toBe(200);
    expect(single.json.source_deleted).toBe(true);
    expect((await payeeRow(singleSrc)).deleted).toBe(true);
  });
});
