/** A sync leaves closed accounts alone, and the first one after an account is reopened reads what it missed (budget-vmnr). */
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { Hono } from 'hono';

import { contracts } from '@shared/contracts/budget';
import { newId } from '@shared/id';
import budget, { findBalanceDrift } from './budget';
import { cleanupFixtures, newAccount, newBudget, type BudgetFixture } from './categorize/testing';
import * as connections from './connections/store';
import { DAILY_SYNC_DAYS, syncConnectionTransactions } from './connections/sync';
import type { AggregatedTransaction, BankAggregator } from './connections/types';
import { pool } from './core/db';
import { dbReady } from './core/test-gate';
import { makeOpCaller } from './core/test-op';
import { httpOnError } from './core/validate';
import type { IdentityUser } from './user';

let b: BudgetFixture;
const app = new Hono();
app.onError(httpOnError);
app.use('*', (c, next) => {
  c.set('user', { id: b.userId, email: 'closed@closed.test', googleSub: null, role: 'user', status: 'active' } satisfies IdentityUser);
  return next();
});
app.route('/', budget);
const op = makeOpCaller(app, contracts);
const day = (ago: number) => new Date(Date.now() - ago * 86_400_000).toISOString().slice(0, 10);

describe.skipIf(!dbReady)('a bank sync and a closed account', () => {
  let connectionId: string;
  /** Per bank account: bank id, how many days ago, amount. */
  let bank: Record<string, [id: string, ago: number, amount: number][]>;
  let asked: string[];

  const sync = async () => {
    const result = await syncConnectionTransactions({
      userId: b.userId,
      connectionId,
      aggregator: {
        environment: 'production',
        listExternalAccounts: async () => [],
        listTransactions: async (account: string, { from }: { from?: string } = {}) => {
          asked.push(account);
          const transactions = (bank[account] ?? []).map(([id, ago, amount]): AggregatedTransaction => ({
            externalId: id, externalAccountId: account, description: `Bank ${id}`, amount, cleared: true, date: day(ago), currencyCode: null,
            raw: { id, accountId: account, description: `Bank ${id}`, date: `${day(ago)}T12:00:00.000Z`, amount: amount / 1000 },
          }));
          return { transactions: transactions.filter((t) => !from || t.date >= from), hasMore: false };
        },
      } as unknown as BankAggregator,
    });
    expect(result.failed).toBe(0);
    expect(await findBalanceDrift(pool, b.budgetId)).toEqual([]);
    return result;
  };
  const close = async (closed: boolean) =>
    expect((await op('budget_accounts_update', { id: b.accountId, budget_id: b.budgetId, closed })).status).toBe(200);
  const link = (accountId: string, external: string | null) =>
    pool.query("update accounts set connection_id = $2, external_account_id = $3, currency = 'BRL' where id = $1", [accountId, external && connectionId, external]);
  /** Everything stored, and what the bank has, gets older. */
  const daysLater = async (days: number) => {
    await pool.query("update transactions set date = date - $2::int, created_at = created_at - make_interval(days => $2) where budget_id = $1", [b.budgetId, days]);
    await pool.query("update connection_transactions set synced_date = synced_date - $2::int, raw_received_at = raw_received_at - make_interval(days => $2) where budget_id = $1", [b.budgetId, days]);
    for (const rows of Object.values(bank)) for (const row of rows) row[1] += days;
  };
  const live = async (accountId = b.accountId) =>
    (await pool.query("select coalesce(split_part(import_id, ':', 2), 'by hand') as id from transactions where account_id = $1 and not deleted order by date, id", [accountId])).rows.map((r) => r.id);

  beforeEach(async () => {
    b = await newBudget('closed');
    connectionId = (await connections.upsertConnection({ userId: b.userId, provider: 'pluggy', externalId: `item-${newId()}`, clientUserId: b.userId, status: 'connected', environment: 'production' })).id;
    await link(b.accountId, 'B1');
    bank = { B1: [['a', 20, -100], ['b', 2, -200]] };
    asked = [];
    await sync();
    expect(await live()).toEqual(['a', 'b']);
  });
  afterEach(() => pool.query('update accounts set connection_id = null, external_account_id = null where budget_id = $1', [b.budgetId]));
  afterAll(cleanupFixtures);

  it('gets nothing while closed, and the other accounts of the connection go on', async () => {
    const open = await newAccount(b.budgetId, 'Open');
    await link(open, 'B2');
    await close(true);
    bank.B1!.push(['c', 0, -300]);
    bank.B2 = [['x', 1, -400]];
    asked = [];
    expect(await sync()).toMatchObject({ added: 1, deleted: 0 });
    expect(asked).toEqual(['B2']);
    expect(await live()).toEqual(['a', 'b']);
    expect(await live(open)).toEqual(['x']);
  });

  it('closed for 90 days with payments in between and reopened: they all come, once, and nothing older', async () => {
    // From before the first import, which the budget never had: its balance was checked without them.
    bank.B1!.push(['before', 25, -5000], ['long before', 70, -6000]);
    await close(true);
    await daysLater(90);
    bank.B1!.push(['g1', 89, -1], ['g2', 60, -2], ['g3', 31, -3], ['g4', 1, -4]);
    expect(await sync()).toMatchObject({ added: 0 });
    await close(false);
    expect(await sync()).toMatchObject({ added: 4, updated: 0, deleted: 0 });
    expect(await live()).toEqual(['a', 'b', 'g1', 'g2', 'g3', 'g4']);
    expect(await sync()).toMatchObject({ added: 0, deleted: 0 });
  });

  it('also when the newest row is a card instalment dated months ahead', async () => {
    await pool.query("update transactions set date = current_date + 150 where budget_id = $1 and import_id = 'pluggy:b'", [b.budgetId]);
    await pool.query("update connection_transactions set synced_date = current_date + 150 where budget_id = $1 and external_transaction_id = 'b'", [b.budgetId]);
    bank.B1!.find(([id]) => id === 'b')![1] = -150;
    await close(true);
    await daysLater(90);
    bank.B1!.push(['g1', 80, -1], ['g2', 45, -2]);
    await close(false);
    expect(await sync()).toMatchObject({ added: 2 });
  });

  it('also when its rows were moved to another account, or deleted by the person', async () => {
    const other = await newAccount(b.budgetId, 'Other');
    const idOf = async (id: string) => (await pool.query('select id from transactions where budget_id = $1 and import_id = $2', [b.budgetId, `pluggy:${id}`])).rows[0].id;
    expect((await op('budget_transactions_update', { budget_id: b.budgetId, id: await idOf('a'), patch: { account_id: other } })).status).toBeLessThan(300);
    expect((await op('budget_transactions_delete', { budget_id: b.budgetId, id: await idOf('b') })).status).toBeLessThan(300);
    await close(true);
    await daysLater(90);
    bank.B1!.push(['g1', 80, -1]);
    await close(false);
    expect(await sync()).toMatchObject({ added: 1, skipped_deleted: 1, skipped_other_account: 1 });
    expect(await live()).toEqual(['g1']);
  });

  it('an account linked to another bank account with few rows gets nothing from before its first days', async () => {
    await link(b.accountId, 'B9');
    bank.B9 = [['n', DAILY_SYNC_DAYS - 2, -10], ['older', DAILY_SYNC_DAYS + 10, -9999]];
    await sync();
    expect(await live()).toEqual(['n', 'a', 'b']);
    await daysLater(5);
    expect(await sync()).toMatchObject({ added: 0 });
    await daysLater(40);
    bank.B9.push(['later', 20, -11]);
    expect(await sync()).toMatchObject({ added: 1 });
    expect(await live()).toEqual(['n', 'a', 'b', 'later']);
  });

  describe('a gap the person filled does not come again', () => {
    const today = () => day(0);
    const byFile = async (rows: [ago: number, amount: number][]) =>
      expect((await op('budget_transactions_bulk_import', {
        budget_id: b.budgetId, account_id: b.accountId,
        txns: rows.map(([ago, amount]) => ({ date: day(ago), payee: 'File', memo: '', outflow: -amount, inflow: 0, category_id: null })),
      })).status).toBe(201);
    const byHand = async (rows: [ago: number, amount: number][]) => {
      for (const [ago, amount] of rows)
        expect((await op('budget_transactions_create', {
          budget_id: b.budgetId,
          txn: { account_id: b.accountId, date: day(ago), payee: 'Hand', category_id: null, memo: '', outflow: -amount, inflow: 0, cleared: 'uncleared', approved: true, flag: null, repeat: 'never' },
        })).status).toBe(201);
    };
    const reconcile = async (balance: number) =>
      expect((await op('budget_accounts_reconcile', { id: b.accountId, budget_id: b.budgetId, stated_balance: balance, date: today() })).status).toBe(204);
    const GAP: [string, number, number][] = [['g1', 85, -1], ['g2', 70, -2], ['g3', 50, -3], ['g4', 40, -4]];
    /** The bank did not answer for 90 days; nothing was closed. */
    beforeEach(async () => {
      await daysLater(90);
      bank.B1!.push(...GAP);
    });

    for (const [how, fill] of [['by file', byFile], ['by hand', byHand]] as const) {
      it(`${how}`, async () => {
        await fill(GAP.map(([, ago, amount]) => [ago, amount]));
        expect(await sync()).toMatchObject({ added: 0, deleted: 0 });
      });
      it(`${how}, and reconciled`, async () => {
        await fill(GAP.map(([, ago, amount]) => [ago, amount]));
        await reconcile(-310);
        expect(await sync()).toMatchObject({ added: 0, deleted: 0 });
      });
      it(`${how}, the first half: only the other half comes`, async () => {
        await fill([[85, -1], [70, -2]]);
        expect(await sync()).toMatchObject({ added: 2, deleted: 0 });
        expect((await live()).filter((id) => id.startsWith('g'))).toEqual(['g3', 'g4']);
      });
    }

    it('by reconciling to the real balance, without the payments', async () => {
      await reconcile(-310);
      expect(await sync()).toMatchObject({ added: 0 });
    });

    it('by another bank account it was linked to meanwhile', async () => {
      await link(b.accountId, 'B9');
      bank.B9 = [['n1', 20, -7]];
      await sync();
      await link(b.accountId, 'B1');
      expect(await sync()).toMatchObject({ added: 0 });
      expect((await live()).filter((id) => id.startsWith('g'))).toEqual([]);
    });

    it('but a payment entered in the last days, as after reopening, says nothing about the time before', async () => {
      await close(true);
      await close(false);
      await byHand([[0, -50]]);
      await byFile([[12, -60]]);
      expect(await sync()).toMatchObject({ added: 4, deleted: 0 });
      expect((await live()).filter((id) => id.startsWith('g'))).toEqual(['g1', 'g2', 'g3', 'g4']);
    });

    it('but the row that closing books does not fill it, nor one planned for later or deleted', async () => {
      await byHand([[60, -99]]);
      await pool.query("update transactions set deleted = true where budget_id = $1 and amount = -99", [b.budgetId]);
      await pool.query('update accounts set uncleared_balance = uncleared_balance + 99 where id = $1', [b.accountId]);
      expect((await op('budget_accounts_update', { id: b.accountId, budget_id: b.budgetId, closed: true, working_balance: 0, date: day(0) })).status).toBe(200);
      await close(false);
      expect(await sync()).toMatchObject({ added: 4, deleted: 0 });
    });
  });

  it('a bank that keeps less than the gap deletes nothing', async () => {
    await close(true);
    await daysLater(90);
    bank.B1 = [['g4', 1, -4]];
    await close(false);
    expect(await sync()).toMatchObject({ added: 1, deleted: 0 });
    expect(await live()).toEqual(['a', 'b', 'g4']);
  });
});
