/**
 * Deleting a category is YNAB's three-case delete (docs/ynab-plan-parity.md §2):
 * nothing assigned and no activity deletes at once; money assigned with no
 * activity deletes and the money goes back to Ready to Assign; activity only
 * deletes when the caller names a destination, and then every row and the
 * assigned money move there in one transaction. Nothing a delete touches may be
 * left uncategorized.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Hono } from 'hono';

import { pool } from '../../core/db';
import { dbReady } from '../../core/test-gate';
import { httpOnError } from '../../core/validate';
import type { IdentityUser } from '../../user';
import categoriesApp from './categories';

const owner: IdentityUser = {
  id: crypto.randomUUID(),
  email: 'catdel-owner@catdel.test',
  googleSub: null,
  role: 'user',
  status: 'active',
};

const budgetId = crypto.randomUUID();
const otherBudgetId = crypto.randomUUID();
const gSpend = crypto.randomUUID();
const gPay = crypto.randomUUID();
const accountId = crypto.randomUUID();

/** Has activity: two whole rows, one split leg, a repeat rule, a scheduled row. */
const srcActive = crypto.randomUUID();
const dstActive = crypto.randomUUID();
/** Assigned money, no activity at all. */
const srcMoney = crypto.randomUUID();
/** Nothing assigned, no activity (one zero assignment row left behind). */
const srcEmpty = crypto.randomUUID();
/** Not eligible destinations. */
const dstHidden = crypto.randomUUID();
const dstGone = crypto.randomUUID();
const dstPayment = crypto.randomUUID();
const dstForeign = crypto.randomUUID();
/** Already deleted, still holding a transaction and assigned money (case 3 repair). */
const srcStranded = crypto.randomUUID();

const txnA = crypto.randomUUID();
const txnB = crypto.randomUUID();
const txnSplit = crypto.randomUUID();
const txnStranded = crypto.randomUUID();
const txnUncategorized = crypto.randomUUID();
const repeatRule = crypto.randomUUID();
const scheduledTxn = crypto.randomUUID();
const payeeId = crypto.randomUUID();

const app = new Hono();
app.onError(httpOnError);
app.use('*', (c, next) => {
  c.set('user', owner);
  return next();
});
app.route('/categories', categoriesApp);

type Err = { error: string; code: string };

const del = (id: string, destination?: string) =>
  app.request(`/categories/${id}?budget_id=${budgetId}${destination ? `&destination_id=${destination}` : ''}`, {
    method: 'DELETE',
  });

async function categoryDeleted(id: string): Promise<boolean> {
  const res = await pool.query<{ deleted: boolean }>('SELECT deleted FROM categories WHERE id = $1', [id]);
  return res.rows[0]?.deleted === true;
}

async function txnCategory(id: string): Promise<string | null> {
  const res = await pool.query<{ category_id: string | null }>('SELECT category_id FROM transactions WHERE id = $1', [id]);
  return res.rows[0]?.category_id ?? null;
}

async function assignmentTotal(categoryId: string, month: string): Promise<number | null> {
  const res = await pool.query<{ budgeted: number }>(
    'SELECT budgeted FROM assignments WHERE budget_id = $1 AND category_id = $2 AND month = $3',
    [budgetId, categoryId, month],
  );
  return res.rows[0] ? Number(res.rows[0].budgeted) : null;
}

async function countWhere(table: string, column: string, value: string): Promise<number> {
  const res = await pool.query<{ n: string }>(`SELECT count(*) AS n FROM ${table} WHERE ${column} = $1`, [value]);
  return Number(res.rows[0]!.n);
}

async function cleanup() {
  await pool.query(`DELETE FROM budgets WHERE name IN ('catdel-test', 'catdel-other')`);
  await pool.query(`DELETE FROM public.users WHERE email LIKE 'catdel-%@catdel.test'`);
}

beforeAll(async () => {
  if (!dbReady) return;
  await cleanup();
  await pool.query(`INSERT INTO public.users (id, email, role) VALUES ($1, $2, 'user')`, [owner.id, owner.email]);
  await pool.query(`INSERT INTO budgets (id, name, owner_user_id) VALUES ($1, 'catdel-test', $3), ($2, 'catdel-other', $3)`, [
    budgetId,
    otherBudgetId,
    owner.id,
  ]);
  await pool.query(
    `INSERT INTO category_groups (id, budget_id, name, sort_order, is_credit_card_payments, internal)
     VALUES ($1, $3, 'Spending', 0, false, false), ($2, $3, 'Credit Card Payments', 1, true, true)`,
    [gSpend, gPay, budgetId],
  );
  await pool.query(
    `INSERT INTO categories (id, budget_id, group_id, name, sort_order, hidden, deleted)
     VALUES ($1, $9, $10, 'Mercado', 0, false, false),
            ($2, $9, $10, 'Feira', 1, false, false),
            ($3, $9, $10, 'Assinaturas', 2, false, false),
            ($4, $9, $10, 'ZZ Test', 3, false, false),
            ($5, $9, $10, 'Escondida', 4, true, false),
            ($6, $9, $10, 'Apagada', 5, false, true),
            ($7, $9, $11, 'Cartao', 0, false, false),
            ($8, $9, $10, 'Antiga', 6, false, true)`,
    [srcActive, dstActive, srcMoney, srcEmpty, dstHidden, dstGone, dstPayment, srcStranded, budgetId, gSpend, gPay],
  );
  await pool.query(
    `INSERT INTO category_groups (id, budget_id, name, sort_order) VALUES ($1, $2, 'Outro', 0)`,
    [crypto.randomUUID(), otherBudgetId],
  );
  await pool.query(
    `INSERT INTO categories (id, budget_id, group_id, name, sort_order)
     SELECT $1, $2, g.id, 'Fora', 0 FROM category_groups g WHERE g.budget_id = $2`,
    [dstForeign, otherBudgetId],
  );
  await pool.query(`INSERT INTO accounts (id, budget_id, name, type, account_group) VALUES ($1, $2, 'Conta', 'checking', 'CASH')`, [
    accountId,
    budgetId,
  ]);
  await pool.query(`INSERT INTO payees (id, budget_id, name, default_category_id) VALUES ($1, $2, 'Padaria', $3)`, [
    payeeId,
    budgetId,
    srcActive,
  ]);

  // Case 3 fixture: whole rows, one split leg, a repeat rule, a scheduled row,
  // a target, notes on both sides and an assignment the destination also has.
  const txns: Array<[string, string | null, number, boolean]> = [
    [txnA, srcActive, -7000, false],
    [txnB, srcActive, -3000, true],
    [txnSplit, null, -3000, false],
    [txnStranded, srcStranded, -1000, false],
    [txnUncategorized, null, -500, false],
  ];
  for (const [id, categoryId, amount, upcoming] of txns) {
    await pool.query(
      `INSERT INTO transactions (id, budget_id, account_id, date, amount, payee_id, category_id, cleared, approved, repeat, upcoming)
       VALUES ($1, $2, $3, '2026-06-10', $4, $5, $6, 'uncleared', true, 'never', $7)`,
      [id, budgetId, accountId, amount, payeeId, categoryId, upcoming],
    );
  }
  await pool.query(
    `INSERT INTO subtransactions (budget_id, transaction_id, amount, category_id)
     VALUES ($1, $2, -1000, $3), ($1, $2, -2000, $4)`,
    [budgetId, txnSplit, srcActive, dstActive],
  );
  await pool.query(
    `INSERT INTO txn_repeat_rules (id, budget_id, account_id, category_id, amount, frequency, next_due_date)
     VALUES ($1, $2, $3, $4, -1000, 'monthly', '2026-07-10')`,
    [repeatRule, budgetId, accountId, srcActive],
  );
  await pool.query(
    `INSERT INTO scheduled_transactions (id, budget_id, account_id, date_first, date_next, frequency, amount, category_id)
     VALUES ($1, $2, $3, '2026-07-10', '2026-07-10', 'monthly', -2000, $4)`,
    [scheduledTxn, budgetId, accountId, srcActive],
  );
  await pool.query(
    `INSERT INTO category_targets (budget_id, category_id, kind, amount_cents) VALUES ($1, $2, 'monthly', 10000)`,
    [budgetId, srcActive],
  );
  await pool.query(
    `INSERT INTO category_notes (budget_id, category_id, month, note) VALUES
       ($1, $2, '2026-06-01', 'nota do mercado'),
       ($1, $2, '2026-07-01', 'julho'),
       ($1, $3, '2026-06-01', 'nota da feira')`,
    [budgetId, srcActive, dstActive],
  );
  await pool.query(
    `INSERT INTO category_suggestions (transaction_id, budget_id, rank, category_id, confidence, source)
     VALUES ($1, $2, 1, $3, 0.9, 'payee')`,
    [txnUncategorized, budgetId, srcActive],
  );
  await pool.query(`INSERT INTO categorize_decisions (transaction_id, budget_id, category_id) VALUES ($1, $2, $3)`, [
    txnA,
    budgetId,
    srcActive,
  ]);
  await pool.query(
    `INSERT INTO assignments (budget_id, month, category_id, budgeted) VALUES
       ($1, '2026-06-01', $2, 4000), ($1, '2026-06-01', $3, 3000),
       ($1, '2026-06-01', $4, 5000), ($1, '2026-07-01', $4, -2000),
       ($1, '2026-06-01', $5, 0), ($1, '2026-06-01', $6, 900)`,
    [budgetId, srcActive, dstActive, srcMoney, srcEmpty, srcStranded],
  );
});

afterAll(async () => {
  if (dbReady) await cleanup();
});

describe.skipIf(!dbReady)('deleting a category', () => {
  test('activity without a destination is refused and changes nothing', async () => {
    const res = await del(srcActive);
    expect(res.status).toBe(409);
    expect(((await res.json()) as Err).code).toBe('category_needs_destination');
    expect(await categoryDeleted(srcActive)).toBe(false);
    expect(await txnCategory(txnA)).toBe(srcActive);
    expect(await assignmentTotal(srcActive, '2026-06-01')).toBe(4000);
  });

  test('the destination must be a live, assignable category of the same budget', async () => {
    const cases: Array<[string, string]> = [
      [srcActive, srcActive],
      [srcActive, dstGone],
      [srcActive, dstHidden],
      [srcActive, dstPayment],
      [srcActive, dstForeign],
    ];
    for (const [source, destination] of cases) {
      const res = await del(source, destination);
      expect(res.status).toBe(400);
      expect(((await res.json()) as Err).code).toBe('invalid_destination_category');
    }
    expect(await categoryDeleted(srcActive)).toBe(false);
  });

  test('case 3: the destination receives every row and the assigned money, in one transaction', async () => {
    const res = await del(srcActive, dstActive);
    expect(res.status).toBe(204);

    // Whole rows (including the upcoming occurrence) and the split leg.
    expect(await txnCategory(txnA)).toBe(dstActive);
    expect(await txnCategory(txnB)).toBe(dstActive);
    const legs = await pool.query<{ category_id: string }>(
      'SELECT category_id FROM subtransactions WHERE transaction_id = $1 ORDER BY amount DESC',
      [txnSplit],
    );
    expect(legs.rows.map((r) => r.category_id)).toEqual([dstActive, dstActive]);

    // Assigned money merges per month; the source keeps no assignment row.
    expect(await assignmentTotal(dstActive, '2026-06-01')).toBe(7000);
    expect(await countWhere('assignments', 'category_id', srcActive)).toBe(0);

    // What follows the money: notes (appended), the repeat rule, the scheduled
    // row, the payee's default category and the accept decision.
    const notes = await pool.query<{ month: string; note: string }>(
      `SELECT to_char(month, 'YYYY-MM') AS month, note FROM category_notes WHERE category_id = $1 ORDER BY month`,
      [dstActive],
    );
    expect(notes.rows).toEqual([
      { month: '2026-06', note: 'nota da feira\n\nnota do mercado' },
      { month: '2026-07', note: 'julho' },
    ]);
    expect(await countWhere('category_notes', 'category_id', srcActive)).toBe(0);
    expect(await countWhere('txn_repeat_rules', 'category_id', srcActive)).toBe(0);
    const rule = await pool.query<{ category_id: string }>('SELECT category_id FROM txn_repeat_rules WHERE id = $1', [repeatRule]);
    expect(rule.rows[0]?.category_id).toBe(dstActive);
    const sched = await pool.query<{ category_id: string }>('SELECT category_id FROM scheduled_transactions WHERE id = $1', [
      scheduledTxn,
    ]);
    expect(sched.rows[0]?.category_id).toBe(dstActive);
    const payee = await pool.query<{ default_category_id: string }>('SELECT default_category_id FROM payees WHERE id = $1', [payeeId]);
    expect(payee.rows[0]?.default_category_id).toBe(dstActive);
    const decision = await pool.query<{ category_id: string }>(
      'SELECT category_id FROM categorize_decisions WHERE transaction_id = $1',
      [txnA],
    );
    expect(decision.rows[0]?.category_id).toBe(dstActive);

    // What does not follow: a suggestion naming a dead category, and the
    // source's funding target (the destination keeps its own goal).
    expect(await countWhere('category_suggestions', 'category_id', srcActive)).toBe(0);
    expect(await countWhere('category_targets', 'category_id', srcActive)).toBe(0);
    expect(await countWhere('category_targets', 'category_id', dstActive)).toBe(0);

    expect(await categoryDeleted(srcActive)).toBe(true);
  });

  test('case 2: money assigned with no activity goes back to Ready to Assign', async () => {
    const res = await del(srcMoney);
    expect(res.status).toBe(204);
    expect(await categoryDeleted(srcMoney)).toBe(true);
    expect(await countWhere('assignments', 'category_id', srcMoney)).toBe(0);
    expect(await assignmentTotal(dstActive, '2026-06-01')).toBe(7000);
  });

  test('case 1: nothing assigned and no activity deletes at once', async () => {
    const res = await del(srcEmpty);
    expect(res.status).toBe(204);
    expect(await categoryDeleted(srcEmpty)).toBe(true);
    expect(await countWhere('assignments', 'category_id', srcEmpty)).toBe(0);
  });

  test('money stranded on an already-deleted category can be moved to a destination', async () => {
    const blocked = await del(srcStranded);
    expect(blocked.status).toBe(409);

    const res = await del(srcStranded, dstActive);
    expect(res.status).toBe(204);
    expect(await txnCategory(txnStranded)).toBe(dstActive);
    expect(await assignmentTotal(dstActive, '2026-06-01')).toBe(7900);
    expect(await countWhere('assignments', 'category_id', srcStranded)).toBe(0);
  });
});
