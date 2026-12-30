/** Groups that share a `sort_order` come back in one order: the person's own first, then by name, then by id. */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { newId } from '@shared/id';

import { pool } from '../../core/db';
import { dbReady } from '../../core/test-gate';
import { exportGroups } from '../store/export';
import { insertCardPaymentsGroup } from '../store/accounts';
import { listGroups } from '../store/groups';

const owner = newId();
const budgetId = newId();
const [firstTwin, secondTwin] = [newId(), newId()].sort() as [string, string];

async function cleanup() {
  await pool.query('DELETE FROM budgets WHERE id = $1', [budgetId]);
  await pool.query('DELETE FROM public.users WHERE id = $1', [owner]);
}

beforeAll(async () => {
  if (!dbReady) return;
  await pool.query(`INSERT INTO public.users (id, email, role) VALUES ($1, $2, 'user')`, [owner, `owner@group-order.test`]);
  await pool.query(`INSERT INTO budgets (id, name, owner_user_id) VALUES ($1, 'group-order-test', $2)`, [budgetId, owner]);
  // Written in the reverse of the order they must be read in.
  for (const [id, name, sortOrder] of [
    [newId(), 'Aluguel', 1],
    [secondTwin, 'Geral', 0],
    [firstTwin, 'Geral', 0],
    [newId(), 'Casa', 0],
  ]) {
    await pool.query('INSERT INTO category_groups (id, budget_id, name, sort_order) VALUES ($1, $2, $3, $4)', [id, budgetId, name, sortOrder]);
  }
});

afterAll(async () => {
  if (dbReady) await cleanup();
});

describe.skipIf(!dbReady)('listGroups', () => {
  const names = (rows: { name?: unknown }[]) => rows.map((g) => g.name);

  test('orders by sort_order, then name, then id', async () => {
    const rows = await listGroups(pool, budgetId);
    expect(names(rows)).toEqual(['Casa', 'Geral', 'Geral', 'Aluguel']);
    expect(rows.slice(1, 3).map((g: { id: string }) => g.id)).toEqual([firstTwin, secondTwin]);
  });

  // Installed apps create a category from a picker in the first group of the list. "Credit Card Payments" ties with a new
  // budget's first group and comes before "Geral" by name.
  test('the first group is one of the person\'s own when the card payments group ties with it, also in a backup', async () => {
    const cards = await insertCardPaymentsGroup(pool, budgetId);
    await pool.query(`DELETE FROM category_groups WHERE budget_id = $1 AND name = 'Casa'`, [budgetId]);
    const order = ['Geral', 'Geral', 'Credit Card Payments', 'Aluguel'];
    expect(names(await listGroups(pool, budgetId))).toEqual(order);
    expect(names(await exportGroups(pool, budgetId))).toEqual(order);
    await pool.query('DELETE FROM category_groups WHERE budget_id = $1 AND id <> $2', [budgetId, cards]);
    expect(names(await listGroups(pool, budgetId))).toEqual(['Credit Card Payments']);
  });
});
