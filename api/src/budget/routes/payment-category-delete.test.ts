/**
 * A card's payment category is the row that carries the card's money: deleting
 * it (directly, or by deleting its group) would move that money onto a
 * deleted-category row and leave the card looking unfunded. YNAB only lets you
 * hide it, so the API refuses with 409 + a translated code, and both doors —
 * `/categories/:id` and `/groups/:id` — answer the same way. An ordinary
 * category and an ordinary group still delete.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Hono } from 'hono';

import { pool } from '../../core/db';
import { dbReady } from '../../core/test-gate';
import { httpOnError } from '../../core/validate';
import type { IdentityUser } from '../../user';
import categoriesApp from './categories';
import groupsApp from './groups';

const owner: IdentityUser = {
  id: crypto.randomUUID(),
  email: 'paycat-owner@paycat.test',
  googleSub: null,
  role: 'user',
  status: 'active',
};
const budgetId = crypto.randomUUID();
const liveGroup = crypto.randomUUID();
const payGroup = crypto.randomUUID();
const liveCat = crypto.randomUUID();
const payCat = crypto.randomUUID();

const app = new Hono();
app.onError(httpOnError);
app.use('*', (c, next) => {
  c.set('user', owner);
  return next();
});
app.route('/categories', categoriesApp);
app.route('/groups', groupsApp);

type Err = { error: string; code: string };

const del = (path: string) => app.request(`${path}?budget_id=${budgetId}`, { method: 'DELETE' });

/** Whether the row still counts as live (not tombstoned) in the database. */
async function live(table: 'categories' | 'category_groups', id: string): Promise<boolean> {
  const res = await pool.query<{ deleted: boolean }>(`SELECT deleted FROM ${table} WHERE id = $1`, [id]);
  return res.rows[0]?.deleted === false;
}

async function cleanup() {
  await pool.query(`DELETE FROM budgets WHERE name = 'paycat-test'`);
  await pool.query(`DELETE FROM public.users WHERE email LIKE 'paycat-%@paycat.test'`);
}

beforeAll(async () => {
  if (!dbReady) return;
  await cleanup();
  await pool.query(`INSERT INTO public.users (id, email, role) VALUES ($1, $2, 'user')`, [owner.id, owner.email]);
  await pool.query(`INSERT INTO budgets (id, name, owner_user_id) VALUES ($1, 'paycat-test', $2)`, [budgetId, owner.id]);
  await pool.query(
    `INSERT INTO category_groups (id, budget_id, name, sort_order, is_credit_card_payments)
     VALUES ($1, $3, 'Spending', 0, false), ($2, $3, 'Credit Card Payments', 1, true)`,
    [liveGroup, payGroup, budgetId],
  );
  await pool.query(
    `INSERT INTO categories (id, budget_id, group_id, name, sort_order)
     VALUES ($1, $3, $4, 'Mercado', 0), ($2, $3, $5, 'Card', 0)`,
    [liveCat, payCat, budgetId, liveGroup, payGroup],
  );
});

afterAll(async () => {
  if (dbReady) await cleanup();
});

describe.skipIf(!dbReady)('a card payment category is hidden, never deleted', () => {
  test('deleting a payment category is refused with 409 and keeps the row', async () => {
    const res = await del(`/categories/${payCat}`);
    expect(res.status).toBe(409);
    const body = (await res.json()) as Err;
    expect(body.code).toBe('payment_category_not_deletable');
    expect(await live('categories', payCat)).toBe(true);
  });

  test('deleting its group is refused with 409 and keeps the group and its category', async () => {
    const res = await del(`/groups/${payGroup}`);
    expect(res.status).toBe(409);
    const body = (await res.json()) as Err;
    expect(body.code).toBe('payment_group_not_deletable');
    expect(await live('category_groups', payGroup)).toBe(true);
    expect(await live('categories', payCat)).toBe(true);
  });

  test('an ordinary category still deletes (204, tombstoned)', async () => {
    const res = await del(`/categories/${liveCat}`);
    expect(res.status).toBe(204);
    expect(await live('categories', liveCat)).toBe(false);
  });

  test('an ordinary group still deletes (204, tombstoned)', async () => {
    const res = await del(`/groups/${liveGroup}`);
    expect(res.status).toBe(204);
    expect(await live('category_groups', liveGroup)).toBe(false);
  });
});
