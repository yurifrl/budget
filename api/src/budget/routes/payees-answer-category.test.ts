/**
 * Payee standing CATEGORY answer (budget-oe8f): fills exactly the rows the
 * Categorize category queue shows as waiting for that payee, leaves decided,
 * transfer-suggested and hand-categorized rows alone, re-opens only rows the
 * old answer filled and still holds, and records an undoable step.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { Hono } from 'hono';

import { contracts } from '../../catalog';
import { pool } from '../../core/db';
import { dbReady } from '../../core/test-gate';
import { makeOpCaller } from '../../core/test-op';
import { httpOnError } from '../../core/validate';
import type { IdentityUser } from '../../user';
import budget from '..';
import { newId } from '@shared/id';

const user: IdentityUser = {
  id: newId(),
  email: 'oe8f-category-answer@syscd.local',
  googleSub: null,
  role: 'user',
  status: 'active',
};
const app = new Hono();
app.onError(httpOnError);
app.use('*', (c, next) => {
  c.set('user', user);
  return next();
});
app.route('/', budget);
const op = makeOpCaller(app, contracts);

const B = newId();
const mainAccount = newId();
const peerAccount = newId();
const groupId = newId();
const foodCategory = newId();
const otherCategory = newId();
const thirdCategory = newId();
let payeeA = '';
let payeeB = '';
let seq = 0;

async function newPayee(name: string): Promise<string> {
  const r = await pool.query<{ id: string }>(
    `INSERT INTO payees (budget_id, name) VALUES ($1, $2) RETURNING id`,
    [B, `${name}-${++seq}`],
  );
  return r.rows[0]!.id;
}

async function newTxn(t: {
  amount: number;
  date?: string;
  payeeId?: string;
  categoryId?: string | null;
}): Promise<string> {
  const r = await pool.query<{ id: string }>(
    `INSERT INTO transactions (budget_id, account_id, date, amount, payee_id, category_id)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
    [B, mainAccount, t.date ?? '2026-01-10', t.amount, t.payeeId ?? payeeA, t.categoryId ?? null],
  );
  return r.rows[0]!.id;
}

async function categoryOf(id: string): Promise<string | null> {
  const r = await pool.query<{ category_id: string | null }>(
    'SELECT category_id FROM transactions WHERE id = $1',
    [id],
  );
  return r.rows[0]?.category_id ?? null;
}

async function setAnswer(payeeId: string, categoryId: string | null) {
  const res = await op('budget_payees_set_answer', {
    id: payeeId,
    budget_id: B,
    answer: categoryId === null ? null : { kind: 'category', category_id: categoryId },
  });
  expect(res.status, JSON.stringify(res.json)).toBe(200);
  return res.json as {
    filled: number;
    reopened: number;
    ambiguous: number;
    unmatched: number;
    skipped: { reason: string; count: number }[];
    remaining: number;
    assignment_id: string | null;
  };
}

describe.skipIf(!dbReady)('payee standing category answer', () => {
  beforeAll(async () => {
    await pool.query(
      `INSERT INTO users (id, google_sub, email, role, status) VALUES ($1, $2, $3, 'user', 'active')`,
      [user.id, user.id, user.email],
    );
    await pool.query('INSERT INTO budgets (id, name, owner_user_id) VALUES ($1, $2, $3)', [B, 'oe8f-answer', user.id]);
    await pool.query(
      `INSERT INTO accounts (id, budget_id, name, type, account_group) VALUES
       ($1, $3, 'Conta', 'checking', 'CASH'), ($2, $3, 'Poupanca', 'savings', 'CASH')`,
      [mainAccount, peerAccount, B],
    );
    await pool.query('INSERT INTO category_groups (id, budget_id, name) VALUES ($1, $2, $3)', [groupId, B, 'G']);
    await pool.query(
      `INSERT INTO categories (id, budget_id, group_id, name) VALUES
       ($1, $4, $5, 'Food'), ($2, $4, $5, 'Other'), ($3, $4, $5, 'Third')`,
      [foodCategory, otherCategory, thirdCategory, B, groupId],
    );
  });

  beforeEach(async () => {
    await pool.query('DELETE FROM transactions WHERE budget_id = $1', [B]);
    await pool.query('DELETE FROM transfer_assignments WHERE budget_id = $1', [B]);
    await pool.query(
      `UPDATE payees SET default_category_id = NULL, transfer_rule = NULL, transfer_rule_account_id = NULL
        WHERE budget_id = $1`,
      [B],
    );
    payeeA = await newPayee('Mercado');
    payeeB = await newPayee('Padaria');
  });

  afterAll(async () => {
    if (!dbReady) return;
    await pool.query('DELETE FROM budgets WHERE id = $1', [B]);
    await pool.query('DELETE FROM users WHERE id = $1', [user.id]);
  });

  test('fills exactly the category queue rows of the payee and reports skipped hand-set rows', async () => {
    const plain = await newTxn({ amount: -10_000, date: '2026-01-01' });
    const plain2 = await newTxn({ amount: -20_000, date: '2026-01-02' });
    const skipped = await newTxn({ amount: -30_000, date: '2026-01-03' });
    await pool.query(
      `INSERT INTO categorize_decisions (transaction_id, budget_id, kind, user_id) VALUES ($1, $2, 'skip', $3)`,
      [skipped, B, user.id],
    );
    const transferSuggested = await newTxn({ amount: -40_000, date: '2026-01-04' });
    await pool.query(
      `INSERT INTO category_suggestions
         (transaction_id, budget_id, rank, category_id, transfer_account_id, confidence, source, status)
       VALUES ($1, $2, 1, NULL, $3, 0.95, 'jev', 'pending')`,
      [transferSuggested, B, peerAccount],
    );
    const handSet = await newTxn({ amount: -50_000, date: '2026-01-05', categoryId: otherCategory });
    const inflow = await newTxn({ amount: 60_000, date: '2026-01-06' });

    const result = await setAnswer(payeeA, foodCategory);

    expect(result.filled).toBe(2);
    expect(result.reopened).toBe(0);
    expect(result.remaining).toBe(0);
    expect(result.ambiguous).toBe(0);
    expect(result.unmatched).toBe(0);
    expect(result.skipped).toEqual([{ reason: 'set_by_hand', count: 1 }]);
    expect(result.assignment_id).not.toBeNull();

    expect(await categoryOf(plain)).toBe(foodCategory);
    expect(await categoryOf(plain2)).toBe(foodCategory);
    expect(await categoryOf(skipped)).toBeNull();
    expect(await categoryOf(transferSuggested)).toBeNull();
    expect(await categoryOf(handSet)).toBe(otherCategory);
    expect(await categoryOf(inflow)).toBeNull();
  });

  test('changing the answer refills only rows the old answer filled and that still hold its category', async () => {
    const stays = await newTxn({ amount: -10_000, date: '2026-01-01' });
    const handChanged = await newTxn({ amount: -30_000, date: '2026-01-03' });
    const moved = await newTxn({ amount: -40_000, date: '2026-01-04' });

    const first = await setAnswer(payeeA, foodCategory);
    expect(first.filled).toBe(3);
    expect(first.reopened).toBe(0);

    await pool.query('UPDATE transactions SET category_id = $1 WHERE id = $2', [thirdCategory, handChanged]);
    // The person moved this row to another payee; its category is now theirs.
    await pool.query('UPDATE transactions SET payee_id = $1 WHERE id = $2', [payeeB, moved]);

    const second = await setAnswer(payeeA, otherCategory);
    // The one row got the new category, so none waits again.
    expect(second.reopened).toBe(0);
    expect(second.filled).toBe(1);
    expect(second.skipped).toEqual([{ reason: 'set_by_hand', count: 1 }]);

    expect(await categoryOf(stays)).toBe(otherCategory);
    expect(await categoryOf(handChanged)).toBe(thirdCategory);
    expect(await categoryOf(moved)).toBe(foodCategory);
  });

  test('undoing an answer step leaves a row reassigned to another payee alone', async () => {
    const moved = await newTxn({ amount: -10_000, date: '2026-01-02' });
    const kept = await newTxn({ amount: -20_000, date: '2026-01-03' });
    const applied = await setAnswer(payeeA, foodCategory);
    expect(applied.filled).toBe(2);

    await pool.query('UPDATE transactions SET payee_id = $1 WHERE id = $2', [payeeB, moved]);

    const undo = await op('budget_transfers_assignment_undo', {
      budget_id: B,
      assignment_id: applied.assignment_id,
    });
    expect(undo.status, JSON.stringify(undo.json)).toBe(200);
    expect(undo.json).toEqual({ unlinked: 1, skipped: 1, rule_removed: false, pairs_left_apart: 0 });
    expect(await categoryOf(moved)).toBe(foodCategory);
    expect(await categoryOf(kept)).toBeNull();
  });

  test('fills every waiting row in one step, past 1000', async () => {
    await pool.query(
      `INSERT INTO transactions (budget_id, account_id, date, amount, payee_id)
       SELECT $1, $2, '2026-02-01', -1000, $3 FROM generate_series(1, 1005)`,
      [B, mainAccount, payeeA],
    );

    const result = await setAnswer(payeeA, foodCategory);

    expect(result.filled).toBe(1005);
    expect(result.remaining).toBe(0);
    const n = await pool.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM transactions WHERE budget_id = $1 AND category_id = $2',
      [B, foodCategory],
    );
    expect(n.rows[0]?.n).toBe(1005);
    // Over 1000 rows, each with its triggers: near the default 5 s on a busy machine.
  }, 30_000);

  test('undo of a category answer step clears only unchanged rows and keeps the answer', async () => {
    const unchanged = await newTxn({ amount: -10_000, date: '2026-01-01' });
    const handChanged = await newTxn({ amount: -20_000, date: '2026-01-02' });

    const applied = await setAnswer(payeeA, foodCategory);
    expect(applied.filled).toBe(2);
    expect(applied.assignment_id).not.toBeNull();

    await pool.query('UPDATE transactions SET category_id = $1 WHERE id = $2', [thirdCategory, handChanged]);

    const undo = await op('budget_transfers_assignment_undo', {
      budget_id: B,
      assignment_id: applied.assignment_id,
    });
    expect(undo.status, JSON.stringify(undo.json)).toBe(200);
    expect(undo.json).toEqual({ unlinked: 1, skipped: 1, rule_removed: false, pairs_left_apart: 0 });

    expect(await categoryOf(unchanged)).toBeNull();
    expect(await categoryOf(handChanged)).toBe(thirdCategory);
    const answer = await pool.query<{ default_category_id: string | null }>(
      'SELECT default_category_id FROM payees WHERE id = $1',
      [payeeA],
    );
    expect(answer.rows[0]?.default_category_id).toBe(foodCategory);
  });
});
