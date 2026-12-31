/** `budget_groups_create` with `only_if_none` (budget-k0zd): however many devices ask at once, a budget without an ordinary group gets one. */
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { Hono } from 'hono';

import { contracts } from '@shared/contracts/budget';

import budget from '..';
import { cleanupFixtures, newBudget, type BudgetFixture } from '../../categorize/testing';
import { pool } from '../../core/db';
import { dbReady } from '../../core/test-gate';
import { makeOpCaller } from '../../core/test-op';
import { httpOnError } from '../../core/validate';
import type { IdentityUser } from '../../user';
import { insertCardPaymentsGroup, lockBudgetRow } from '../store/accounts';
import { insertGroupLast } from '../store/groups';

let b: BudgetFixture;
const app = new Hono();
app.onError(httpOnError);
app.use('*', (c, next) => {
  c.set('user', { id: b.userId, email: 'k0zd@syscd.local', googleSub: null, role: 'user', status: 'active' } satisfies IdentityUser);
  return next();
});
app.route('/', budget);
const op = makeOpCaller(app, contracts);

describe.skipIf(!dbReady)('a group only if the budget has none (budget-k0zd)', () => {
  const create = async (extra: Record<string, unknown> = { only_if_none: true }): Promise<string> => {
    const res = await op('budget_groups_create', { budget_id: b.budgetId, name: 'Geral', ...extra });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    return res.json.id;
  };
  const own = async () =>
    (await pool.query<{ id: string }>('select id from category_groups where budget_id = $1 and not deleted and not is_credit_card_payments and not internal', [b.budgetId])).rows.map((r) => r.id);

  beforeEach(async () => {
    b = await newBudget('k0zd');
    await pool.query('delete from categories where budget_id = $1', [b.budgetId]);
    await pool.query('delete from category_groups where budget_id = $1', [b.budgetId]);
    await insertCardPaymentsGroup(pool, b.budgetId);
  });
  afterAll(cleanupFixtures);

  test('many at once make one, and all get it', async () => {
    const ids = await Promise.all(Array.from({ length: 8 }, () => create()));
    expect(await own()).toEqual([ids[0]!]);
    expect(new Set(ids).size).toBe(1);
  });

  test('one that asks while another device is making it waits, then gets that one', async () => {
    const other = await pool.connect();
    try {
      await other.query('begin');
      await lockBudgetRow(other, b.budgetId);
      const made = await insertGroupLast(other, b.budgetId, 'Geral');
      let done = false;
      const mine = create().finally(() => (done = true));
      await Bun.sleep(300);
      expect(done).toBe(false);
      await other.query('commit');
      expect(await mine).toBe(made.id);
    } finally {
      await other.query('rollback');
      other.release();
    }
    expect(await own()).toHaveLength(1);
  });

  test('any group of the person\'s own will do, whatever its name; a deleted one, the card payments and the app\'s own do not count', async () => {
    await pool.query("insert into category_groups (budget_id, name, internal) values ($1, 'App', true)", [b.budgetId]);
    await pool.query("insert into category_groups (budget_id, name, deleted) values ($1, 'Geral', true)", [b.budgetId]);
    const first = await create();
    expect(await own()).toEqual([first]);
    await pool.query("update category_groups set name = 'Casa' where id = $1", [first]);
    expect(await create()).toBe(first);
  });

  test('without it a second group of the same name is made, as before', async () => {
    const first = await create();
    expect(await create({})).not.toBe(first);
    expect(await create({ only_if_none: false })).not.toBe(first);
    expect(await own()).toHaveLength(3);
  });
});
