/** Repeat rules from and into a closed account pause until it is reopened (budget-vmnr). */
import { afterAll, afterEach, beforeEach, describe, expect, it, setSystemTime } from 'bun:test';
import { Hono } from 'hono';
import { Client } from 'pg';

import { contracts } from '@shared/contracts/budget';
import { cleanupFixtures, newBudget, type BudgetFixture } from '../../categorize/testing';
import { pool } from '../../core/db';
import { dbReady } from '../../core/test-gate';
import { makeOpCaller } from '../../core/test-op';
import { httpOnError } from '../../core/validate';
import type { IdentityUser } from '../../user';
import budget, { findBalanceDrift } from '..';

const START = Date.parse('2026-03-01T12:00:00Z');

describe.skipIf(!dbReady)('a repeat rule and a closed account', () => {
  let b: BudgetFixture;
  let open: string;
  let old: string;
  const app = new Hono();
  app.onError(httpOnError);
  app.use('*', (c, next) => {
    c.set('user', { id: b.userId, email: 'paused@paused.test', googleSub: null, role: 'user', status: 'active' } satisfies IdentityUser);
    return next();
  });
  app.route('/', budget);
  const op = makeOpCaller(app, contracts);
  const ok = async (name: string, input: Record<string, unknown>) => {
    const res = await op(name, { budget_id: b.budgetId, ...input });
    expect(res.status, JSON.stringify(res.json)).toBeLessThan(300);
    return res.json;
  };
  /** What the app does when it is opened, and the worker now and then. */
  const onDay = async (days: number) => {
    setSystemTime(new Date(START + days * 86_400_000));
    await ok('budget_repeat_rules_generate', {});
  };
  const account = async (name: string) => (await ok('budget_accounts_create', { name, type: 'checking', balance: 0 })).id as string;
  /** Every two weeks, first on 6 March. */
  const rule = (account_id: string, payee: string) =>
    ok('budget_repeat_rules_create', { account_id, payee, category_id: null, memo: null, outflow: 500, inflow: 0, frequency: 'every-other-week', next_due_date: '2026-03-06' });
  const close = (closed: boolean) => ok('budget_accounts_update', { id: old, closed });
  const entered = async (id: string) =>
    (await pool.query('select date::text as date from transactions where account_id = $1 and not deleted and not upcoming order by date', [id])).rows.map((r) => r.date.slice(5));
  const planned = async (id: string) =>
    (await pool.query('select date::text as date from transactions where account_id = $1 and not deleted and upcoming order by date', [id])).rows.map((r) => r.date.slice(5));

  beforeEach(async () => {
    setSystemTime(new Date(START));
    b = await newBudget('paused');
    open = await account('Open');
    old = await account('Old');
  });
  afterEach(async () => {
    expect(await findBalanceDrift(pool, b.budgetId)).toEqual([]);
    setSystemTime();
  });
  afterAll(cleanupFixtures);

  for (const [what, home, payee] of [
    ['its own rule', () => old, 'Rent'],
    ['a repeating transfer into it', () => open, 'Transfer : Old'],
    ['a repeating transfer out of it', () => old, 'Transfer : Open'],
  ] as const)
    it(`${what} books and plans nothing while it is closed, and goes on without the missed ones`, async () => {
      await rule(home(), payee);
      await onDay(6);
      expect(await entered(home())).toEqual(['03-06']);
      await close(true);
      const before = await planned(home());
      expect(before.slice(0, 3)).toEqual(['03-20', '04-03', '04-17']);
      await onDay(40);
      expect(await entered(home())).toEqual(['03-06']);
      expect(await planned(home())).toEqual(before);

      await close(false);
      await onDay(41);
      expect(await entered(home())).toEqual(['03-06']);
      expect((await planned(home()))[0]).toBe('04-17');
      await onDay(48);
      expect(await entered(home())).toEqual(['03-06', '04-17']);
      if (payee.startsWith('Transfer')) expect(await entered(home() === old ? open : old)).toEqual(['03-06', '04-17']);
    });

  it('after a long time it starts again with the next day of the schedule', async () => {
    await rule(old, 'Rent');
    await close(true);
    await onDay(200);
    await close(false);
    await onDay(200);
    expect(await entered(old)).toEqual([]);
    expect((await planned(old))[0]).toBe('09-18');
  });

  it('reopened late in the evening in Brazil, books the occurrence of that day', async () => {
    await rule(old, 'Rent');
    await close(true);
    // 23:30 on 6 March there, 7 March in UTC.
    setSystemTime(new Date('2026-03-07T02:30:00Z'));
    await ok('budget_accounts_update', { id: old, closed: false, date: '2026-03-06' });
    await ok('budget_repeat_rules_generate', {});
    expect(await entered(old)).toEqual(['03-06']);
  });

  it('waits for both accounts of a transfer', async () => {
    await rule(open, 'Transfer : Old');
    await close(true);
    await ok('budget_accounts_update', { id: open, closed: true });
    await onDay(40);
    await close(false);
    await onDay(41);
    expect(await entered(open)).toEqual([]);
    await ok('budget_accounts_update', { id: open, closed: false });
    await onDay(48);
    expect(await entered(open)).toEqual(['04-17']);
  });

  it('the account closed while its transfer is being booked: both sides, or neither', async () => {
    await rule(open, 'Transfer : Old');
    setSystemTime(new Date(START + 6 * 86_400_000));
    const client = Client.prototype as unknown as { query: (...args: unknown[]) => unknown };
    const query = client.query;
    let closing: ReturnType<typeof close> | undefined;
    client.query = async function (...args) {
      const result = await query.apply(this, args);
      // Just after the occurrence became a real row. It is closed at once, or has to wait for the booking.
      if (!closing && typeof args[0] === 'string' && args[0].includes('SET upcoming = false')) {
        closing = close(true);
        await Promise.race([closing, Bun.sleep(400)]);
      }
      return result;
    };
    try {
      await ok('budget_repeat_rules_generate', {});
    } finally {
      client.query = query;
    }
    await closing;
    expect(await entered(old)).toEqual(await entered(open));
    expect(await entered(open)).toEqual(['03-06']);
  });

  it('a rule of other accounts goes on', async () => {
    await rule(open, 'Rent');
    await close(true);
    await onDay(20);
    expect(await entered(open)).toEqual(['03-06', '03-20']);
  });

  it('deleting the closed account does not book what waited in the open one', async () => {
    await rule(open, 'Transfer : Old');
    await onDay(6);
    await close(true);
    await onDay(40);
    await ok('budget_accounts_delete', { id: old });
    await onDay(41);
    expect(await entered(open)).toEqual(['03-06']);
    expect(await planned(open)).toEqual([]);
  });
});
