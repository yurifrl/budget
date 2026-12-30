/**
 * Payee multi-select merge (budget-haib): merging N payees into one kept payee,
 * the recorded undo, and what each moves or restores.
 *
 * Through the operations (contract paths), in process, DB-gated. Every test
 * makes its own budget; budgets are deleted in afterAll.
 */
import { fillBankColumns } from '../../connections/testing';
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

const user: IdentityUser = { id: newId(), email: 'payee-merge@syscd.local', googleSub: null, role: 'user', status: 'active' };
const app = new Hono();
app.onError(httpOnError);
app.use('*', (c, next) => {
  c.set('user', user);
  return next();
});
app.route('/', budget);
const op = makeOpCaller(app, contracts);

const budgets: string[] = [];
async function newBudget(): Promise<string> {
  const id = newId();
  await pool.query('INSERT INTO budgets (id, name, owner_user_id) VALUES ($1,$2,$3)', [id, 'payee-merge', user.id]);
  await pool.query('INSERT INTO budget_members (budget_id, user_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [id, user.id]);
  budgets.push(id);
  return id;
}
async function payee(b: string, name: string, ownerBudget = b): Promise<string> {
  const res = await op('budget_payees_create', { budget_id: ownerBudget, name });
  expect(res.status).toBe(201);
  return res.json.id as string;
}
async function account(b: string, name: string): Promise<string> {
  const id = newId();
  await pool.query(
    `INSERT INTO accounts (id, budget_id, name, type, account_group) VALUES ($1,$2,$3,'checking','CASH')`,
    [id, b, name],
  );
  return id;
}
async function category(b: string, name: string): Promise<string> {
  const group = await pool.query<{ id: string }>(
    `INSERT INTO category_groups (budget_id, name, sort_order) VALUES ($1,$2,0) RETURNING id`,
    [b, `Group ${name}`],
  );
  const cat = await pool.query<{ id: string }>(
    `INSERT INTO categories (budget_id, group_id, name) VALUES ($1,$2,$3) RETURNING id`,
    [b, group.rows[0]!.id, name],
  );
  return cat.rows[0]!.id;
}
async function txn(b: string, acc: string, payeeId: string, deleted = false): Promise<string> {
  const r = await pool.query<{ id: string }>(
    `INSERT INTO transactions (budget_id, account_id, date, payee_id, amount, deleted)
     VALUES ($1,$2,'2026-01-05',$3,-1000,$4) RETURNING id`,
    [b, acc, payeeId, deleted],
  );
  return r.rows[0]!.id;
}
async function shadow(b: string, txnId: string, payeeName: string): Promise<void> {
  await pool.query(
    `INSERT INTO connection_transactions (transaction_id, budget_id, provider, external_transaction_id, last_synced_payload)
     VALUES ($1,$2,'pluggy',$3,$4::jsonb)`,
    [txnId, b, `ext-${txnId}`, JSON.stringify({ amount: -1000, payee: payeeName })],
  );
  await fillBankColumns(pool, [txnId]);
}
async function relatedRow(b: string, acc: string, txnId: string, payeeId: string, table: string): Promise<string> {
  if (table === 'scheduled_transactions') {
    const r = await pool.query<{ id: string }>(
      `INSERT INTO scheduled_transactions (budget_id, account_id, date_first, date_next, frequency, payee_id)
       VALUES ($1,$2,'2026-01-01','2026-02-01','monthly',$3) RETURNING id`,
      [b, acc, payeeId],
    );
    return r.rows[0]!.id;
  }
  if (table === 'scheduled_subtransactions') {
    throw new Error('create the scheduled parent first');
  }
  if (table === 'txn_repeat_rules') {
    const r = await pool.query<{ id: string }>(
      `INSERT INTO txn_repeat_rules (budget_id, account_id, payee_id, amount, frequency, next_due_date)
       VALUES ($1,$2,$3,-1000,'monthly','2026-02-01') RETURNING id`,
      [b, acc, payeeId],
    );
    return r.rows[0]!.id;
  }
  if (table === 'payee_locations') {
    const r = await pool.query<{ id: string }>(
      `INSERT INTO payee_locations (budget_id, payee_id, latitude, longitude) VALUES ($1,$2,'1','2') RETURNING id`,
      [b, payeeId],
    );
    return r.rows[0]!.id;
  }
  if (table === 'transfer_assignments') {
    const r = await pool.query<{ id: string }>(
      `INSERT INTO transfer_assignments (budget_id, payee_id) VALUES ($1,$2) RETURNING id`,
      [b, payeeId],
    );
    return r.rows[0]!.id;
  }
  const r = await pool.query<{ id: string }>(
    `INSERT INTO subtransactions (budget_id, transaction_id, amount, payee_id) VALUES ($1,$2,100,$3) RETURNING id`,
    [b, txnId, payeeId],
  );
  return r.rows[0]!.id;
}
async function payeeOn(b: string, id: string) {
  const r = await pool.query<{ name: string; deleted: boolean; hidden: boolean; default_category_id: string | null }>(
    'SELECT name, deleted, hidden, default_category_id FROM payees WHERE budget_id = $1 AND id = $2',
    [b, id],
  );
  return r.rows[0]!;
}
async function txnOn(b: string, id: string) {
  const r = await pool.query<{ payee_id: string | null; deleted: boolean }>(
    'SELECT payee_id, deleted FROM transactions WHERE budget_id = $1 AND id = $2',
    [b, id],
  );
  return r.rows[0]!;
}
async function shadowPayee(b: string, id: string): Promise<string | null> {
  const r = await pool.query<{ payee: string | null }>(
    `SELECT last_synced_payload->>'payee' AS payee FROM connection_transactions WHERE budget_id = $1 AND transaction_id = $2`,
    [b, id],
  );
  return r.rows[0]?.payee ?? null;
}
async function relatedPayee(b: string, table: string, id: string): Promise<string | null> {
  const r = await pool.query<{ payee_id: string | null }>(`SELECT payee_id FROM ${table} WHERE budget_id = $1 AND id = $2`, [b, id]);
  return r.rows[0]!.payee_id;
}
async function rulesOn(b: string, payeeId: string): Promise<[string, string][]> {
  const r = await pool.query<{ match_type: string; condition: string }>(
    'SELECT match_type, condition FROM payee_renaming_rules WHERE budget_id = $1 AND payee_id = $2 ORDER BY match_type, condition',
    [b, payeeId],
  );
  return r.rows.map((row) => [row.match_type, row.condition]);
}
const addRule = (b: string, id: string, match_type: string, condition: string) =>
  op('budget_payees_rename_rules_add', { id, budget_id: b, match_type, condition });

beforeAll(async () => {
  if (!dbReady) return;
  await pool.query(`INSERT INTO users (id, google_sub, email, role, status) VALUES ($1,$2,$3,'user','active')`, [user.id, user.id, user.email]);
});
afterAll(async () => {
  if (!dbReady) return;
  await pool.query('DELETE FROM budgets WHERE id = ANY($1)', [budgets]);
  await pool.query('DELETE FROM users WHERE id = $1', [user.id]);
});

describe.skipIf(!dbReady)('payee multi-select merge and undo', () => {
  test('merges N payees into one, moves every reference, and undo puts it all back', async () => {
    const b = await newBudget();
    const acc = await account(b, 'Checking');
    const catTarget = await category(b, 'Target Cat');
    const catSource = await category(b, 'Source Cat');
    const target = await payee(b, 'Uber Rides');
    const s1 = await payee(b, 'Dl *Uberrides');
    const s2 = await payee(b, 'DL *UberRides');
    const third = await payee(b, 'Other Rule Holder');
    await pool.query('UPDATE payees SET default_category_id = $3 WHERE budget_id = $1 AND id = $2', [b, target, catTarget]);
    await pool.query('UPDATE payees SET default_category_id = $3, hidden = true WHERE budget_id = $1 AND id = $2', [b, s2, catSource]);
    expect((await addRule(b, s1, 'contains', 'DL *UBER')).status).toBe(201);
    expect((await addRule(b, third, 'is', 'DL *UberRides')).status).toBe(201);

    const t1 = await txn(b, acc, s1);
    const t2 = await txn(b, acc, s2);
    const td = await txn(b, acc, s2, true);
    await shadow(b, t1, 'Dl *Uberrides');
    await shadow(b, t2, 'DL *UberRides');
    await shadow(b, td, 'DL *UberRides');

    const tables = ['subtransactions', 'txn_repeat_rules', 'payee_locations', 'transfer_assignments'];
    const related: [string, string][] = [];
    for (const table of tables) related.push([table, await relatedRow(b, acc, t1, table === 'transfer_assignments' ? s2 : s1, table)]);
    const scheduled = await relatedRow(b, acc, t1, s1, 'scheduled_transactions');
    related.push(['scheduled_transactions', scheduled]);
    const scheduledSub = await pool.query<{ id: string }>(
      `INSERT INTO scheduled_subtransactions (budget_id, scheduled_transaction_id, amount, payee_id)
       VALUES ($1,$2,100,$3) RETURNING id`,
      [b, scheduled, s1],
    );
    related.push(['scheduled_subtransactions', scheduledSub.rows[0]!.id]);

    const merged = await op('budget_payees_merge_many', {
      budget_id: b,
      source_ids: [s1, s2],
      target_id: target,
      name: 'Uber Rides Merged',
    });
    expect(merged.status, JSON.stringify(merged.json)).toBe(200);
    expect(typeof merged.json.merge_id).toBe('string');
    expect(merged.json).toMatchObject({
      target_id: target,
      target_name: 'Uber Rides Merged',
      merged_transactions: 2,
      merged_deleted_transactions: 1,
      answer: { outcome: 'conflict', conflict: true, answer: { kind: 'category', category_id: catTarget } },
      rules_created: 1,
      rules_moved: 2,
    });
    // The public source shape does not leak the hidden flag kept for undo.
    expect(merged.json.sources).toEqual([
      { id: s1, name: 'Dl *Uberrides', transaction_count: 1 },
      { id: s2, name: 'DL *UberRides', transaction_count: 1 },
    ]);
    expect([...merged.json.rule_conditions].sort()).toEqual(['DL *UberRides', 'Dl *Uberrides', 'Uber Rides']);
    const mergeId = merged.json.merge_id as string;

    // Idempotent retry: same request returns the recorded merge, moving nothing twice.
    const retry = await op('budget_payees_merge_many', {
      budget_id: b,
      source_ids: [s1, s2],
      target_id: target,
      name: 'Uber Rides Merged',
    });
    expect(retry.status).toBe(200);
    expect(retry.json.merge_id).toBe(mergeId);
    expect(retry.json.merged_transactions).toBe(2);
    expect((await payeeOn(b, target)).name).toBe('Uber Rides Merged');
    expect(await payeeOn(b, s1)).toMatchObject({ deleted: true, name: expect.stringContaining('merged:') });
    expect(await payeeOn(b, s2)).toMatchObject({ deleted: true, name: expect.stringContaining('merged:') });

    for (const id of [t1, t2, td]) expect((await txnOn(b, id)).payee_id).toBe(target);
    expect((await txnOn(b, td)).deleted).toBe(true);
    for (const id of [t1, t2, td]) expect(await shadowPayee(b, id)).toBe('Uber Rides Merged');
    for (const [table, id] of related) expect(await relatedPayee(b, table, id)).toBe(target);
    expect(await rulesOn(b, target)).toEqual([
      ['contains', 'DL *UBER'],
      ['is', 'DL *UberRides'],
      ['is', 'Uber Rides'],
    ]);
    expect(await rulesOn(b, s1)).toEqual([]);
    expect(await rulesOn(b, third)).toEqual([]);

    // Future rows with a disappearing name land on the kept payee.
    const later = await op('budget_transaction_add', { budget_id: b, account_id: acc, amount: -1000, payee: 'Dl *Uberrides' });
    expect(later.status).toBe(201);
    expect((await txnOn(b, later.json.id as string)).payee_id).toBe(target);

    const undone = await op('budget_payees_merge_undo', { budget_id: b, merge_id: mergeId });
    expect(undone.status, JSON.stringify(undone.json)).toBe(200);
    expect(undone.json).toMatchObject({
      merge_id: mergeId,
      restored_payees: 2,
      restored_transactions: 3,
      restored_rows: 6,
      restored_rules: 3,
      skipped: [],
    });
    expect(await payeeOn(b, target)).toMatchObject({ name: 'Uber Rides', deleted: false });
    expect(await payeeOn(b, s1)).toMatchObject({ name: 'Dl *Uberrides', deleted: false, hidden: false });
    expect(await payeeOn(b, s2)).toMatchObject({ name: 'DL *UberRides', deleted: false, hidden: true });
    expect(await payeeOn(b, target)).toMatchObject({ default_category_id: catTarget });
    expect((await txnOn(b, t1)).payee_id).toBe(s1);
    expect((await txnOn(b, t2)).payee_id).toBe(s2);
    expect(await txnOn(b, td)).toMatchObject({ payee_id: s2, deleted: true });
    // The row created after the merge was not moved by it, so undo leaves it on the kept payee.
    expect((await txnOn(b, later.json.id as string)).payee_id).toBe(target);
    expect(await shadowPayee(b, t1)).toBe('Dl *Uberrides');
    expect(await shadowPayee(b, t2)).toBe('DL *UberRides');
    expect(await shadowPayee(b, td)).toBe('DL *UberRides');
    for (const [table, id] of related) expect(await relatedPayee(b, table, id)).toBe(table === 'transfer_assignments' ? s2 : s1);
    expect(await rulesOn(b, s1)).toEqual([['contains', 'DL *UBER']]);
    expect(await rulesOn(b, third)).toEqual([['is', 'DL *UberRides']]);
    expect(await rulesOn(b, target)).toEqual([]);

    // Undo works once; a second call restores nothing.
    const twice = await op('budget_payees_merge_undo', { budget_id: b, merge_id: mergeId });
    expect(twice.status).toBe(200);
    expect(twice.json).toMatchObject({
      restored_payees: 0,
      restored_transactions: 0,
      restored_rows: 0,
      restored_rules: 0,
      skipped: [{ what: 'target_changed', name: 'Uber Rides Merged' }],
    });
  });

  test('undo restores an adopted answer only when nothing changed it since; changed pieces are skipped', async () => {
    const b = await newBudget();
    const acc = await account(b, 'Checking');
    const cat = await category(b, 'Adopted Cat');
    const catLater = await category(b, 'Later Cat');
    const target = await payee(b, 'Keep');
    const source = await payee(b, 'Merge Me');
    const other = await payee(b, 'Elsewhere');
    await pool.query('UPDATE payees SET default_category_id = $3 WHERE budget_id = $1 AND id = $2', [b, source, cat]);
    const t1 = await txn(b, acc, source);
    const t2 = await txn(b, acc, source);
    const subStay = await relatedRow(b, acc, t1, source, 'subtransactions');
    const subMove = await relatedRow(b, acc, t2, source, 'payee_locations');
    await shadow(b, t1, 'Merge Me');

    const merged = await op('budget_payees_merge_many', { budget_id: b, source_ids: [source], target_id: target });
    expect(merged.status, JSON.stringify(merged.json)).toBe(200);
    expect(merged.json.answer).toEqual({ outcome: 'adopted', answer: { kind: 'category', category_id: cat }, conflict: false });
    expect((await payeeOn(b, target)).default_category_id).toBe(cat);
    expect(await rulesOn(b, target)).toEqual([['is', 'Merge Me']]);

    // Change pieces after the merge: rename target, answer, move one row and one related row.
    await pool.query('UPDATE payees SET name = $3, default_category_id = $4 WHERE budget_id = $1 AND id = $2', [b, target, 'Keep Now', catLater]);
    await pool.query('UPDATE transactions SET payee_id = $3 WHERE budget_id = $1 AND id = $2', [b, t2, other]);
    await pool.query('UPDATE payee_locations SET payee_id = $3 WHERE budget_id = $1 AND id = $2', [b, subMove, other]);

    const undone = await op('budget_payees_merge_undo', { budget_id: b, merge_id: merged.json.merge_id as string });
    expect(undone.status, JSON.stringify(undone.json)).toBe(200);
    expect(undone.json).toMatchObject({
      restored_payees: 1,
      restored_transactions: 1,
      restored_rows: 1,
      restored_rules: 1,
      skipped: [{ what: 'answer', name: 'Keep Now' }],
    });
    // The target's rename and answer changed since the merge: left alone.
    expect(await payeeOn(b, target)).toMatchObject({ name: 'Keep Now', default_category_id: catLater, deleted: false });
    expect(await payeeOn(b, source)).toMatchObject({ name: 'Merge Me', deleted: false });
    expect((await txnOn(b, t1)).payee_id).toBe(source);
    expect((await txnOn(b, t2)).payee_id).toBe(other);
    expect(await shadowPayee(b, t1)).toBe('Merge Me');
    expect(await relatedPayee(b, 'subtransactions', subStay)).toBe(source);
    expect(await relatedPayee(b, 'payee_locations', subMove)).toBe(other);
    expect(await rulesOn(b, target)).toEqual([]);
  });

  test('adopted answer with no change since goes back to none on undo', async () => {
    const b = await newBudget();
    const cat = await category(b, 'Adopted Cat');
    const target = await payee(b, 'Keep');
    const source = await payee(b, 'Merge Me');
    await pool.query('UPDATE payees SET default_category_id = $3 WHERE budget_id = $1 AND id = $2', [b, source, cat]);
    const merged = await op('budget_payees_merge_many', { budget_id: b, source_ids: [source], target_id: target });
    expect(merged.json.answer.outcome).toBe('adopted');
    expect((await payeeOn(b, target)).default_category_id).toBe(cat);
    const undone = await op('budget_payees_merge_undo', { budget_id: b, merge_id: merged.json.merge_id as string });
    expect(undone.status).toBe(200);
    expect((await payeeOn(b, target)).default_category_id).toBeNull();
  });

  test('refuses self, unknown/other-budget ids and transfer payees', async () => {
    const b = await newBudget();
    const otherBudget = await newBudget();
    const a = await payee(b, 'A');
    const bPayee = await payee(b, 'B');
    const foreign = await payee(b, 'Foreign');
    await pool.query('UPDATE payees SET budget_id = $1 WHERE id = $2', [otherBudget, foreign]);

    const self = await op('budget_payees_merge_many', { budget_id: b, source_ids: [a], target_id: a });
    expect(self.status).toBe(400);
    expect(self.json.code).toBe('cannot_merge_into_itself');
    const noSource = await op('budget_payees_merge_many', { budget_id: b, source_ids: [foreign], target_id: bPayee });
    expect(noSource.status).toBe(404);
    const noTarget = await op('budget_payees_merge_many', { budget_id: b, source_ids: [a], target_id: foreign });
    expect(noTarget.status).toBe(404);

    const acc = await account(b, 'Transfer Account');
    const transferPayee = newId();
    await pool.query(
      `INSERT INTO payees (id, budget_id, name, transfer_account_id) VALUES ($1,$2,'Transfer : Transfer Account',$3)`,
      [transferPayee, b, acc],
    );
    const asSource = await op('budget_payees_merge_many', { budget_id: b, source_ids: [transferPayee], target_id: bPayee });
    expect(asSource.status).toBe(409);
    expect(asSource.json).toMatchObject({ code: 'transfer_payee_protected', params: { name: 'Transfer : Transfer Account' } });
    const asTarget = await op('budget_payees_merge_many', { budget_id: b, source_ids: [a], target_id: transferPayee });
    expect(asTarget.status).toBe(409);
    expect(asTarget.json).toMatchObject({ code: 'transfer_payee_protected', params: { name: 'Transfer : Transfer Account' } });
    expect(await payeeOn(b, bPayee)).toMatchObject({ deleted: false, name: 'B' });
    expect(await payeeOn(b, a)).toMatchObject({ deleted: false, name: 'A' });
  });
});
