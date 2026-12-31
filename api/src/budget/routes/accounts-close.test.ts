/** Closing an account that still has money: one adjustment row takes its transactions to zero, as the dialog says (budget-alb2). */
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { Hono } from 'hono';

import { contracts } from '@shared/contracts/budget';
import { newId } from '@shared/id';
import { cleanupFixtures, newAccount, newBudget, type BudgetFixture } from '../../categorize/testing';
import { pool, withTransaction } from '../../core/db';
import { dbReady } from '../../core/test-gate';
import { makeOpCaller } from '../../core/test-op';
import { httpOnError } from '../../core/validate';
import type { IdentityUser } from '../../user';
import budget, { countClosedAccounts, findBalanceDrift, ledger } from '..';

const KINDS = [
  ['a cash account', { type: 'checking', group: 'CASH' }, 1],
  ['an account outside the plan', { type: 'otherAsset', group: 'CASH', onBudget: false }, 1],
  ['a card with a debt', { type: 'creditCard', group: 'CREDIT' }, -1],
] as const;

describe.skipIf(!dbReady)('closing an account with money in it', () => {
  let b: BudgetFixture;
  const app = new Hono();
  app.onError(httpOnError);
  app.use('*', (c, next) => {
    c.set('user', { id: b.userId, email: 'close@close.test', googleSub: null, role: 'user', status: 'active' } satisfies IdentityUser);
    return next();
  });
  app.route('/', budget);
  const op = makeOpCaller(app, contracts);
  const update = (id: string, patch: Record<string, unknown>) => op('budget_accounts_update', { id, budget_id: b.budgetId, ...patch });
  /** What the app sends for "Adjust Balance & Close". */
  const close = (id: string) => update(id, { working_balance: 0, closed: true });
  const add = async (account_id: string, amount: number, cleared: 'cleared' | 'uncleared') => {
    const res = await op('budget_transactions_create', {
      budget_id: b.budgetId,
      txn: { account_id, date: '2026-01-10', payee: 'Shop', category_id: null, memo: '', outflow: Math.max(0, -amount), inflow: Math.max(0, amount), cleared, approved: true, flag: null, repeat: 'never' },
    });
    expect(res.status, JSON.stringify(res.json)).toBe(201);
  };
  /** An account with 5000 cleared and 2000 uncleared, or the same owed. */
  const withMoney = async (of: Parameters<typeof newAccount>[2] = {}, sign = 1) => {
    const id = await newAccount(b.budgetId, `Old ${newId()}`, of);
    await add(id, sign * 5000, 'cleared');
    await add(id, sign * 2000, 'uncleared');
    return id;
  };
  const adjustments = async (id: string) =>
    (
      await pool.query(
        `select t.id, t.amount::int, p.name as payee, t.category_id, t.cleared, t.approved, t.date = current_date as today, t.transfer_account_id
           from transactions t join payees p on p.id = t.payee_id where t.account_id = $1 and not t.deleted and p.name <> 'Shop'`,
        [id],
      )
    ).rows;
  const state = async (id: string) =>
    (await pool.query('select closed, (cleared_balance + uncleared_balance)::int as balance, (select coalesce(sum(amount), 0)::int from transactions where account_id = a.id and not deleted) as rows from accounts a where id = $1', [id])).rows[0];
  const noDrift = async () => expect(await findBalanceDrift(pool, b.budgetId)).toEqual([]);

  beforeEach(async () => {
    b = await newBudget('close');
  });
  afterEach(() => pool.query('update accounts set connection_id = null where budget_id = $1', [b.budgetId]));
  afterAll(cleanupFixtures);

  for (const [what, of, sign] of KINDS)
    it(`books one row that takes ${what} to zero`, async () => {
      const id = await withMoney(of, sign);
      const res = await close(id);
      expect(res).toMatchObject({ status: 200, json: { closed: true } });
      expect(res.json.cleared_balance + res.json.uncleared_balance).toBe(0);
      expect(await adjustments(id)).toEqual([
        { id: expect.any(String), amount: sign * -7000, payee: 'Reconciliation Adjustment', category_id: null, cleared: 'cleared', approved: true, today: true, transfer_account_id: null },
      ]);
      expect(await state(id)).toEqual({ closed: true, balance: 0, rows: 0 });
      await noDrift();
    });

  it('books nothing when there is nothing to take out', async () => {
    const id = await newAccount(b.budgetId, 'Empty');
    await add(id, 5000, 'cleared');
    await add(id, -5000, 'uncleared');
    expect((await close(id)).status).toBe(200);
    expect(await adjustments(id)).toEqual([]);
    expect(await state(id)).toEqual({ closed: true, balance: 0, rows: 0 });
  });

  it('leaves the money alone when the request names no balance', async () => {
    const id = await withMoney();
    expect((await update(id, { closed: true })).status).toBe(200);
    expect(await adjustments(id)).toEqual([]);
    expect(await state(id)).toEqual({ closed: true, balance: 7000, rows: 7000 });
  });

  it('counts the rows, not a balance typed by hand before, which still books nothing itself', async () => {
    const id = await withMoney();
    expect((await update(id, { working_balance: 9000 })).status).toBe(200);
    expect(await adjustments(id)).toEqual([]);
    expect(await state(id)).toEqual({ closed: false, balance: 9000, rows: 7000 });
    expect((await close(id)).status).toBe(200);
    expect(await adjustments(id)).toMatchObject([{ amount: -7000 }]);
    expect(await state(id)).toEqual({ closed: true, balance: 0, rows: 0 });
    await noDrift();
  });

  it('is all or nothing: when the request is refused, no row is there and the account is open', async () => {
    const id = await withMoney();
    expect((await update(id, { working_balance: 0, closed: true, link: { connectionId: newId(), externalAccountId: 'x' } })).status).toBe(404);
    expect(await adjustments(id)).toEqual([]);
    expect(await state(id)).toEqual({ closed: false, balance: 7000, rows: 7000 });
    await noDrift();
  });

  it('sent twice at once, books one row', async () => {
    const id = await withMoney();
    expect((await Promise.all([close(id), close(id)])).map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await adjustments(id)).toHaveLength(1);
    await noDrift();
  });

  it('waits for a bank sync that writes the budget, and changes nothing when that takes too long', async () => {
    const id = await withMoney();
    const res = await withTransaction(pool, async (client) => {
      await ledger.lockBudgetImportWrites(client, [b.budgetId], 'exclusive');
      return close(id);
    });
    expect(res).toMatchObject({ status: 409, json: { code: 'bank_sync_running' } });
    expect(await state(id)).toEqual({ closed: false, balance: 7000, rows: 7000 });
  }, 20_000);

  it('reopened, keeps the row and the zero; without the row the money is back, and closing takes it out again', async () => {
    const id = await withMoney();
    await close(id);
    expect((await update(id, { closed: false })).status).toBe(200);
    const [row] = await adjustments(id);
    expect(row).toMatchObject({ amount: -7000 });
    expect(await state(id)).toEqual({ closed: false, balance: 0, rows: 0 });

    expect((await update(id, { closed: true })).status).toBe(200);
    expect(await adjustments(id)).toHaveLength(1);
    await update(id, { closed: false });

    expect((await op('budget_transactions_delete', { budget_id: b.budgetId, id: row.id })).status).toBeLessThan(300);
    expect(await state(id)).toEqual({ closed: false, balance: 7000, rows: 7000 });
    await close(id);
    expect(await adjustments(id)).toMatchObject([{ amount: -7000 }]);
    expect(await state(id)).toEqual({ closed: true, balance: 0, rows: 0 });
    await noDrift();
  });

  it('the count finds the accounts closed before this, by kind, and no others', async () => {
    const before = await countClosedAccounts(pool);
    for (const [, of, sign] of KINDS) {
      const old = await withMoney(of, sign);
      // As the version before left it.
      await pool.query('update accounts set closed = true, uncleared_balance = -cleared_balance where id = $1', [old]);
      await close(await withMoney(of, sign));
    }
    await update(await withMoney(), { closed: true });
    const after = await countClosedAccounts(pool);
    const more = Object.fromEntries(Object.entries(after).map(([key, n]) => [key, n - before[key as keyof typeof before]]));
    expect(more).toEqual({ closed: 7, off_cash: 1, off_card: 1, off_outside_plan: 1, budgets_off: 1, with_money: 1 });
  });
});
