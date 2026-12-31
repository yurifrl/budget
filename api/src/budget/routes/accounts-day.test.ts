/** The rows an account operation books are dated with the person's day, not the server's (budget-7keq). */
import { afterAll, afterEach, beforeEach, describe, expect, it, setSystemTime } from 'bun:test';
import { Hono } from 'hono';

import { contracts } from '@shared/contracts/budget';
import { cleanupFixtures, newAccount, newBudget, type BudgetFixture } from '../../categorize/testing';
import { pool } from '../../core/db';
import { dbReady } from '../../core/test-gate';
import { makeOpCaller } from '../../core/test-op';
import { httpOnError } from '../../core/validate';
import type { IdentityUser } from '../../user';
import budget from '..';

describe.skipIf(!dbReady)('at 23:30 on the last day of a month in Brazil', () => {
  let b: BudgetFixture;
  const app = new Hono();
  app.onError(httpOnError);
  app.use('*', (c, next) => {
    c.set('user', { id: b.userId, email: 'day@day.test', googleSub: null, role: 'user', status: 'active' } satisfies IdentityUser);
    return next();
  });
  app.route('/', budget);
  const op = makeOpCaller(app, contracts);
  const daysOf = async (accountId: string) =>
    (await pool.query('select date::text as date, amount::int from transactions where account_id = $1 and not deleted order by created_at, id', [accountId])).rows;
  /** A new account with 5000 in it, and the operation that books a row there. */
  const booking = {
    'the starting balance': async (day: object) =>
      (await op('budget_accounts_create', { budget_id: b.budgetId, name: 'New', type: 'checking', balance: 5000, ...day })).json.id as string,
    'a reconcile': async (day: object) => {
      const id = await newAccount(b.budgetId, 'Checked');
      expect((await op('budget_accounts_reconcile', { id, budget_id: b.budgetId, stated_balance: 5000, ...day })).status).toBe(204);
      return id;
    },
    'closing with money': async (day: object) => {
      const id = await newAccount(b.budgetId, 'Old');
      expect((await op('budget_accounts_update', { id, budget_id: b.budgetId, closed: true, working_balance: 5000, ...day })).status).toBe(200);
      return id;
    },
  };

  beforeEach(async () => {
    b = await newBudget('day');
    setSystemTime(new Date('2026-01-31T23:30:00-03:00'));
  });
  afterEach(() => void setSystemTime());
  afterAll(cleanupFixtures);

  for (const [what, book] of Object.entries(booking)) {
    it(`${what} is on the day the app sends`, async () => {
      expect(await daysOf(await book({ date: '2026-01-31' }))).toEqual([{ date: '2026-01-31', amount: 5000 }]);
    });
    it(`${what} from an app that sends none is on the UTC day, like a transaction added without a date`, async () => {
      expect(await daysOf(await book({}))).toEqual([{ date: '2026-02-01', amount: 5000 }]);
    });
  }
});
