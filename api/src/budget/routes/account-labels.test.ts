/**
 * Tests for the plan account label (categories.account_id and
 * category_groups.account_id): set and clear, the row's own label read back,
 * the create accepting it, an account of another budget / a deleted account
 * rejected (404), and deleting an account clearing the labels that named it.
 *
 * The inherited label (a category with no own label is labelled through its
 * group) is a client-side rule: the read always returns the row's OWN label,
 * null meaning "none of its own", which is what these rows assert.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Hono } from 'hono';

import { pool } from '../../core/db';
import { dbReady } from '../../core/test-gate';
import { httpOnError } from '../../core/validate';
import type { IdentityUser } from '../../user';
import accountsApp from './accounts';
import categoriesApp from './categories';
import groupsApp from './groups';

const mk = (tag: string): IdentityUser => ({
  id: crypto.randomUUID(),
  email: `label-${tag}@accountlabel.test`,
  googleSub: null,
  role: 'user',
  status: 'active',
});
const owner = mk('owner');
const budgetId = crypto.randomUUID();
const otherBudgetId = crypto.randomUUID();
const groupId = crypto.randomUUID();
const accountId = crypto.randomUUID();
const closedId = crypto.randomUUID();
const foreignId = crypto.randomUUID();
const deletedId = crypto.randomUUID();
const json = { 'content-type': 'application/json' };

const app = new Hono();
app.onError(httpOnError);
app.use('*', (c, next) => {
  c.set('user', owner);
  return next();
});
app.route('/categories', categoriesApp);
app.route('/groups', groupsApp);
app.route('/accounts', accountsApp);

type Category = { id: string; name: string; account_id: string | null };
type Group = { id: string; name: string; account_id: string | null };
const send = (method: string, path: string, body?: unknown) =>
  app.request(path, { method, headers: json, body: body === undefined ? undefined : JSON.stringify(body) });
const createCategory = async (name: string, extra: Record<string, unknown> = {}) => {
  const res = await send('POST', '/categories', { budget_id: budgetId, group_id: groupId, name, sort_order: 0, ...extra });
  const body = (await res.json()) as Category & { error?: string };
  if (res.status !== 200) throw new Error(`create ${name} failed: ${res.status} ${body.error ?? ''}`);
  return body;
};
const categories = async () => (await (await app.request(`/categories?budget_id=${budgetId}`)).json()) as Category[];
const groups = async () => (await (await app.request(`/groups?budget_id=${budgetId}`)).json()) as Group[];
const categoryLabel = async (id: string) => (await categories()).find((c) => c.id === id)?.account_id;
const groupLabel = async (id: string) => (await groups()).find((g) => g.id === id)?.account_id;

/** PATCH a label endpoint: `budget_id` travels in the query, the label in the body. */
const setLabel = (path: string, accountId: string | null) =>
  send('PATCH', `${path}?budget_id=${budgetId}`, { account_id: accountId });

async function cleanup() {
  await pool.query(`DELETE FROM budgets WHERE name IN ('account-label-test', 'account-label-other')`);
  await pool.query(`DELETE FROM public.users WHERE email LIKE 'label-%@accountlabel.test'`);
}

beforeAll(async () => {
  if (!dbReady) return;
  await cleanup();
  await pool.query(`INSERT INTO public.users (id, email, role) VALUES ($1, $2, 'user')`, [owner.id, owner.email]);
  await pool.query(`INSERT INTO budgets (id, name, owner_user_id) VALUES ($1, 'account-label-test', $2)`, [budgetId, owner.id]);
  await pool.query(`INSERT INTO budgets (id, name, owner_user_id) VALUES ($1, 'account-label-other', $2)`, [
    otherBudgetId,
    owner.id,
  ]);
  await pool.query(`INSERT INTO category_groups (id, budget_id, name, sort_order) VALUES ($1, $2, 'Bills', 0)`, [
    groupId,
    budgetId,
  ]);
  await pool.query(
    `INSERT INTO accounts (id, budget_id, name, type, account_group, closed) VALUES ($1, $2, 'Checking', 'checking', 'CASH', false)`,
    [accountId, budgetId],
  );
  await pool.query(
    `INSERT INTO accounts (id, budget_id, name, type, account_group, closed) VALUES ($1, $2, 'Old Card', 'creditCard', 'CREDIT', true)`,
    [closedId, budgetId],
  );
  await pool.query(
    `INSERT INTO accounts (id, budget_id, name, type, account_group, closed) VALUES ($1, $2, 'Foreign', 'checking', 'CASH', false)`,
    [foreignId, otherBudgetId],
  );
  await pool.query(
    `INSERT INTO accounts (id, budget_id, name, type, account_group, closed, deleted)
     VALUES ($1, $2, 'Gone', 'checking', 'CASH', true, true)`,
    [deletedId, budgetId],
  );
});

afterAll(async () => {
  if (dbReady) await cleanup();
});

describe.skipIf(!dbReady)('plan account label', () => {
  test('a new category and a new group start with no label of their own', async () => {
    const cat = await createCategory('No label');
    expect(cat.account_id).toBeNull();
    expect(await groupLabel(groupId)).toBeNull();
  });

  test('a group is labelled and the label is cleared with null', async () => {
    const res = await setLabel(`/groups/${groupId}/account`, accountId);
    expect(res.status).toBe(204);
    expect(await groupLabel(groupId)).toBe(accountId);

    expect((await setLabel(`/groups/${groupId}/account`, null)).status).toBe(204);
    expect(await groupLabel(groupId)).toBeNull();
  });

  test('a category carries its own label independently of its group', async () => {
    await setLabel(`/groups/${groupId}/account`, accountId);
    const own = await createCategory('Own label', { account_id: accountId });
    const inherited = await createCategory('Inherits');
    // The read returns the row's own label only: the second row is labelled
    // through its group, which is what a client resolves.
    expect(own.account_id).toBe(accountId);
    expect(inherited.account_id).toBeNull();

    // Closed accounts are live (they still hold money), so a label may name one.
    expect((await setLabel(`/categories/${own.id}/account`, closedId)).status).toBe(204);
    expect(await categoryLabel(own.id)).toBe(closedId);
    expect((await setLabel(`/categories/${own.id}/account`, null)).status).toBe(204);
    expect(await categoryLabel(own.id)).toBeNull();
    await setLabel(`/groups/${groupId}/account`, null);
  });

  test('an account of another budget, a deleted account or an unknown id is a 404', async () => {
    for (const bad of [foreignId, deletedId, crypto.randomUUID()]) {
      expect((await setLabel(`/groups/${groupId}/account`, bad)).status).toBe(404);
      const cat = await createCategory(`Bad ${bad}`);
      expect((await setLabel(`/categories/${cat.id}/account`, bad)).status).toBe(404);
      expect((await send('POST', '/categories', { budget_id: budgetId, group_id: groupId, name: `Create ${bad}`, sort_order: 0, account_id: bad })).status).toBe(
        404,
      );
    }
    expect(await groupLabel(groupId)).toBeNull();
  });

  test('an unknown row is a 404 even with a valid account', async () => {
    expect((await setLabel(`/groups/${crypto.randomUUID()}/account`, accountId)).status).toBe(404);
    expect((await setLabel(`/categories/${crypto.randomUUID()}/account`, accountId)).status).toBe(404);
  });

  test('deleting an account clears the labels that named it, leaving the rows readable', async () => {
    const cat = await createCategory('Closing', { account_id: closedId });
    await setLabel(`/groups/${groupId}/account`, closedId);

    const res = await send('DELETE', `/accounts/${closedId}?budget_id=${budgetId}`);
    expect(res.status).toBe(204);

    // Soft delete: the FK never fires, so the handler clears the labels itself.
    expect(await categoryLabel(cat.id)).toBeNull();
    expect(await groupLabel(groupId)).toBeNull();
  });
});
