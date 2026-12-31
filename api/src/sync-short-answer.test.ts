/**
 * A bank answer that is too short, but not empty (budget-2qhi): a row is deleted only after two complete answers at least a day
 * apart lack it, and one the sync deleted comes back when the bank sends it again.
 */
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
  c.set('user', { id: b.userId, email: 'short@syscd.local', googleSub: null, role: 'user', status: 'active' } satisfies IdentityUser);
  return next();
});
app.route('/', budget);
const op = makeOpCaller(app, contracts);
const ok = async (name: Parameters<typeof op>[0], input: Record<string, unknown>) => {
  const res = await op(name, { budget_id: b.budgetId, ...input });
  expect(res.status, JSON.stringify(res.json)).toBeLessThan(300);
  return res.json;
};
const day = (ago: number) => new Date(Date.now() - ago * 86_400_000).toISOString().slice(0, 10);

describe.skipIf(!dbReady)('a bank answer that is too short (budget-2qhi)', () => {
  let connectionId: string;
  let sent: AggregatedTransaction[];
  let hasMore: boolean;
  /** The first day each pull asked for. */
  let asked: (string | undefined)[];

  const up = (id: string, amount: number, date = day(2), status: 'POSTED' | 'PENDING' = 'POSTED'): AggregatedTransaction => ({
    externalId: id,
    externalAccountId: 'B1',
    description: `Bank ${id}`,
    amount,
    cleared: status === 'POSTED',
    date,
    currencyCode: null,
    raw: { id, accountId: 'B1', description: `Bank ${id}`, date: `${date}T12:00:00.000Z`, amount: amount / 1000, status },
  });
  /** The bank sends what lies in the period it is asked for. */
  const sync = async (ignoreWatermark = false) => {
    const result = await syncConnectionTransactions({
      userId: b.userId,
      connectionId,
      ignoreWatermark,
      aggregator: {
        environment: 'production',
        listExternalAccounts: async () => [],
        listTransactions: async (_account: string, { from }: { from?: string }) => {
          asked.push(from);
          return { transactions: structuredClone(sent.filter((t) => !from || t.date >= from)), hasMore };
        },
      } as unknown as BankAggregator,
    });
    expect(result.failed).toBe(0);
    expect(await findBalanceDrift(pool, b.budgetId)).toEqual([]);
    return result;
  };
  const live = async () =>
    (await pool.query<{ id: string }>("select split_part(import_id, ':', 2) as id from transactions where budget_id = $1 and not deleted order by 1", [b.budgetId])).rows.map((r) => r.id);
  const rowOf = async (bankId: string) =>
    (await pool.query('select id, amount::int, category_id, payee_id, approved, deleted from transactions where budget_id = $1 and import_id = $2', [b.budgetId, `pluggy:${bankId}`])).rows[0];
  const hoursLater = (hours: number) =>
    pool.query("update connection_transactions set missing_since = missing_since - make_interval(hours => $2) where budget_id = $1", [b.budgetId, hours]);
  const food = async () =>
    (await pool.query("with g as (insert into category_groups (budget_id, name) values ($1, 'G') returning id) insert into categories (budget_id, group_id, name) select $1, id, 'Food' from g returning id", [b.budgetId])).rows[0].id as string;
  /** The row is a day older, so out of the days of a daily sync when it was on the first of them. */
  const aDayOlder = async (bankId: string) => {
    const { id } = await rowOf(bankId);
    await pool.query('update transactions set date = date - 1 where id = $1', [id]);
    await pool.query('update connection_transactions set synced_date = synced_date - 1 where transaction_id = $1', [id]);
  };
  const without = (...ids: string[]) => sent.filter((t) => !ids.includes(t.externalId));

  beforeEach(async () => {
    b = await newBudget('short');
    connectionId = (await connections.upsertConnection({ userId: b.userId, provider: 'pluggy', externalId: `item-${newId()}`, clientUserId: b.userId, status: 'connected', environment: 'production' })).id;
    await pool.query("update accounts set connection_id = $2, external_account_id = 'B1', currency = 'BRL' where id = $1", [b.accountId, connectionId]);
    hasMore = false;
    asked = [];
    sent = [up('a', -1000), up('b', -2000), up('c', -3000), up('d', -4000)];
    expect(await sync()).toMatchObject({ added: 4 });
  });
  afterEach(() => pool.query('update accounts set connection_id = null, external_account_id = null where budget_id = $1', [b.budgetId]));
  afterAll(cleanupFixtures);

  for (const reimport of [false, true]) {
    describe(reimport ? 're-import history' : 'daily sync', () => {
      it('one short answer deletes nothing, and the next full one leaves every row as it was', async () => {
        const all = sent;
        const before = await Promise.all(['a', 'b', 'c', 'd'].map(rowOf));
        sent = [up('a', -1000)];
        expect(await sync(reimport)).toMatchObject({ deleted: 0 });
        expect(await live()).toEqual(['a', 'b', 'c', 'd']);
        sent = all;
        expect(await sync(reimport)).toMatchObject({ added: 0, deleted: 0, skipped_deleted: 0 });
        expect(await Promise.all(['a', 'b', 'c', 'd'].map(rowOf))).toEqual(before);
      });

      it('a row goes with the first answer without it that comes a day after the first one', async () => {
        sent = without('b');
        expect(await sync(reimport)).toMatchObject({ deleted: 0 });
        await hoursLater(23);
        expect(await sync(reimport)).toMatchObject({ deleted: 0 });
        await hoursLater(2);
        expect(await sync(reimport)).toMatchObject({ deleted: 1 });
        expect(await live()).toEqual(['a', 'c', 'd']);
      });

      it('the count starts again when the bank sent the row in between', async () => {
        const all = sent;
        sent = without('b');
        expect(await sync(reimport)).toMatchObject({ deleted: 0 });
        await hoursLater(25);
        sent = all;
        await sync(reimport);
        sent = without('b');
        expect(await sync(reimport)).toMatchObject({ deleted: 0 });
        expect(await live()).toEqual(['a', 'b', 'c', 'd']);
      });

      it('an empty or cut answer counts neither as the first nor as the second', async () => {
        const short = without('b');
        for (const [rows, more] of [[[], false], [short, true]] as const) {
          [sent, hasMore] = [[...rows], more];
          await sync(reimport);
          await hoursLater(25);
        }
        [sent, hasMore] = [short, false];
        expect(await sync(reimport)).toMatchObject({ deleted: 0 });
        await hoursLater(25);
        for (const [rows, more] of [[[], false], [short, true]] as const) {
          [sent, hasMore] = [[...rows], more];
          expect(await sync(reimport)).toMatchObject({ deleted: 0 });
        }
        expect(await live()).toEqual(['a', 'b', 'c', 'd']);
      });

      it('a row the sync deleted comes back as it was, once, when the bank sends it again', async () => {
        const all = sent;
        await pool.query('update transactions set approved = true, category_id = $2 where id = $1', [(await rowOf('b')).id, await food()]);
        const before = await rowOf('b');
        sent = without('b');
        await sync(reimport);
        await hoursLater(25);
        expect(await sync(reimport)).toMatchObject({ deleted: 1 });
        sent = all;
        expect(await sync(reimport)).toMatchObject({ added: 0, skipped_deleted: 0 });
        expect(await live()).toEqual(['a', 'b', 'c', 'd']);
        expect(await rowOf('b')).toEqual(before);
        expect(await sync(reimport)).toMatchObject({ added: 0, deleted: 0, updated: 0 });
      });

      it('a row the person deleted stays deleted, also when the bank had just left it out', async () => {
        const all = sent;
        sent = without('b');
        expect(await sync(reimport)).toMatchObject({ deleted: 0 });
        await ok('budget_transactions_delete', { id: (await rowOf('b')).id });
        await hoursLater(25);
        await sync(reimport);
        sent = all;
        expect(await sync(reimport)).toMatchObject({ added: 0, skipped_deleted: 1 });
        expect(await live()).toEqual(['a', 'c', 'd']);
      });

      it('a pending row that came back under a new id goes at once, one for each new row; any other pending row waits', async () => {
        sent = [...sent, up('p1', -7000, day(3), 'PENDING'), up('p2', -7000, day(3), 'PENDING'), up('p3', -9000, day(3), 'PENDING')];
        await sync(reimport);
        sent = [...without('p1', 'p2', 'p3'), up('posted', -7000, day(1))];
        expect(await sync(reimport)).toMatchObject({ added: 1, deleted: 1 });
        const left = await live();
        expect(left).toContain('p3');
        expect(left.filter((id) => ['p1', 'p2'].includes(id))).toHaveLength(1);
      });

      it('a posted row does not go at once because another payment has its amount', async () => {
        sent = [...without('b'), up('new', -2000, day(1))];
        expect(await sync(reimport)).toMatchObject({ added: 1, deleted: 0 });
        expect(await live()).toContain('b');
      });
    });
  }

  /** `bankId` as the sync deleted it: gone from two answers a day apart. */
  const withdrawn = async (bankId: string) => {
    const all = sent;
    sent = without(bankId);
    await sync();
    await hoursLater(25);
    expect(await sync()).toMatchObject({ deleted: 1 });
    sent = all;
  };
  const facts = async (id: string) =>
    (await pool.query("select id, account_id, amount::int, category_id, memo, cleared, deleted, split_part(import_id, ':', 2) as bank_id from transactions where id = $1", [id])).rows[0];
  const move = async (bankId: string, account: string) => ok('budget_transactions_update', { id: (await rowOf(bankId)).id, patch: { account_id: account } });

  it('equal pending rows of several days all go for their booked ones, also when the nearest day is needed by another', async () => {
    sent = [...sent, up('p1', -7000, day(6), 'PENDING'), up('p2', -7000, day(20), 'PENDING')];
    await sync();
    // `b1` is nearer to `p2`, but `b2` can only be `p2`.
    sent = [...without('p1', 'p2'), up('b1', -7000, day(14)), up('b2', -7000, day(22))];
    expect(await sync()).toMatchObject({ added: 2, deleted: 2 });
    expect(await live()).toEqual(['a', 'b', 'b1', 'b2', 'c', 'd']);
  });

  it('a pending row replaced by a guess is there again when the bank sends it after all', async () => {
    sent = [...sent, up('p', -7000, day(3), 'PENDING')];
    await sync();
    const all = sent;
    // The only one it can be: the row became that one, so `p` is new.
    sent = [...without('p'), up('other', -7000, day(1))];
    expect(await sync()).toMatchObject({ added: 0, updated: 1, deleted: 0 });
    sent = [...all, up('other', -7000, day(1))];
    expect(await sync()).toMatchObject({ added: 1, deleted: 0 });
    expect(await live()).toEqual(['a', 'b', 'c', 'd', 'other', 'p']);
  });

  it('a pending row that went for one of two booked ones comes back when the bank sends it after all', async () => {
    sent = [...sent, up('p', -7000, day(3), 'PENDING')];
    await sync();
    const all = sent;
    const booked = [up('one', -7000, day(1)), up('two', -7000, day(1))];
    sent = [...without('p'), ...booked];
    expect(await sync()).toMatchObject({ added: 2, deleted: 1 });
    sent = [...all, ...booked];
    expect(await sync()).toMatchObject({ added: 0, restored: 1 });
    expect(await live()).toEqual(['a', 'b', 'c', 'd', 'one', 'p', 'two']);
  });

  it('a row the person edits while the bank leaves it out stays', async () => {
    sent = without('b');
    await sync();
    await ok('budget_transactions_update', { id: (await rowOf('b')).id, patch: { memo: 'mine' } });
    await hoursLater(25);
    expect(await sync()).toMatchObject({ deleted: 0 });
    expect(await live()).toContain('b');
  });

  it('a split row comes back without the categories that were deleted since', async () => {
    const { id } = await rowOf('b');
    const [gone, kept] = [await food(), b.food];
    await pool.query('insert into subtransactions (budget_id, transaction_id, amount, category_id) values ($1, $2, -500, $3), ($1, $2, -1500, $4)', [b.budgetId, id, gone, kept]);
    await withdrawn('b');
    await pool.query('update categories set deleted = true where id = $1', [gone]);
    expect(await sync()).toMatchObject({ restored: 1 });
    const { rows } = await pool.query('select amount::int, category_id from subtransactions where transaction_id = $1 and not deleted order by amount', [id]);
    expect(rows).toEqual([{ amount: -1500, category_id: kept }, { amount: -500, category_id: null }]);
  });

  it('a row the sync deleted comes back also when it left the days of a daily sync since, as long as the bank shows it', async () => {
    sent = [...sent, up('edge', -8000, day(DAILY_SYNC_DAYS)), up('older', -9000, day(DAILY_SYNC_DAYS + 5))];
    await sync();
    const { id } = await rowOf('edge');
    const before = await facts(id);
    await withdrawn('edge');
    await aDayOlder('edge');
    sent = sent.map((t) => (t.externalId === 'edge' ? up('edge', -8000, day(DAILY_SYNC_DAYS + 1)) : t));
    expect(await sync()).toMatchObject({ restored: 1, added: 0, deleted: 0 });
    expect(await facts(id)).toEqual(before);
    await hoursLater(25);
    expect(await sync()).toMatchObject({ restored: 0, added: 0, deleted: 0, kept_missing: 0 });
    // One the person deleted does not, wherever it is.
    await ok('budget_transactions_delete', { id });
    expect(await sync()).toMatchObject({ restored: 0 });
    expect(await live()).toEqual(['a', 'b', 'c', 'd']);
  });

  it('after a long gap a pending row from before it goes for its booked one, and only for that', async () => {
    sent = [up('shop', -7000, day(2), 'PENDING'), up('taken back', -7700, day(2), 'PENDING'), up('kept', -500, day(3))];
    await sync();
    // 60 days without an answer; the bank keeps fewer than that of the rows nobody asked about.
    await pool.query('update transactions set date = date - 60, created_at = created_at - make_interval(days => 60) where budget_id = $1', [b.budgetId]);
    await pool.query('update connection_transactions set synced_date = synced_date - 60, raw_received_at = raw_received_at - make_interval(days => 60) where budget_id = $1', [b.budgetId]);
    sent = [up('booked', -7000, day(60)), up('new', -300, day(1))];
    // `shop` became `booked`.
    expect(await sync()).toMatchObject({ added: 1, updated: 1, deleted: 0, kept_missing: 0 });
    for (let n = 0; n < 2; n++) {
      expect(await live()).toEqual(['a', 'b', 'booked', 'c', 'd', 'kept', 'new', 'taken back']);
      await hoursLater(25);
      await sync();
    }
  });

  it('but not a pending one from before those days: it may have gone for a booked one, and nothing would remove it again', async () => {
    sent = [...sent, up('p', -7000, day(DAILY_SYNC_DAYS), 'PENDING')];
    await sync();
    sent = [...without('p'), up('one', -7000, day(DAILY_SYNC_DAYS - 3)), up('two', -7000, day(DAILY_SYNC_DAYS - 3))];
    expect(await sync()).toMatchObject({ added: 2, deleted: 1 });
    await aDayOlder('p');
    const p = (status: 'PENDING' | 'POSTED') => [...without('p'), up('p', -7000, day(DAILY_SYNC_DAYS + 1), status)];
    sent = p('PENDING');
    expect(await sync()).toMatchObject({ added: 0, restored: 0 });
    expect(await live()).toEqual(['a', 'b', 'c', 'd', 'one', 'two']);
    // Booked itself, it is another payment after all.
    sent = p('POSTED');
    expect(await sync()).toMatchObject({ added: 0, restored: 1 });
    expect(await live()).toEqual(['a', 'b', 'c', 'd', 'one', 'p', 'two']);
  });

  it('a moved row comes back in the account it was moved to, once', async () => {
    const other = await newAccount(b.budgetId, 'Other');
    await move('b', other);
    const { id } = await rowOf('b');
    const before = await facts(id);
    await withdrawn('b');
    expect(await sync()).toMatchObject({ restored: 1, added: 0 });
    expect(await facts(id)).toEqual(before);
    expect(await sync()).toMatchObject({ restored: 0, added: 0, skipped_other_account: 1 });
  });

  for (const state of ['closed', 'deleted'] as const)
    it(`a moved row whose account was ${state} since stays deleted`, async () => {
      const other = await newAccount(b.budgetId, 'Other');
      await move('b', other);
      await withdrawn('b');
      await pool.query(`update accounts set ${state} = true where id = $1`, [other]);
      expect(await sync()).toMatchObject({ restored: 0, added: 0, skipped_deleted: 1 });
      expect(await live()).toEqual(['a', 'c', 'd']);
    });

  it('Fresh Start keeps who deleted a row', async () => {
    await withdrawn('b');
    await ok('budget_transactions_delete', { id: (await rowOf('c')).id });
    const { created } = await ok('budget_fresh_start', {});
    expect(await sync()).toMatchObject({ added: 0, restored: 1, skipped_deleted: 1 });
    const { rows } = await pool.query("select split_part(import_id, ':', 2) as id from transactions where budget_id = $1 and not deleted and import_id is not null order by 1", [created.id]);
    expect(rows.map((r) => r.id)).toEqual(['a', 'b', 'd']);
    await pool.query('delete from budgets where id = $1', [created.id]);
  });

  it('a row first missed on the last day of a daily sync goes the next day, and what the bank has from before those days stays out', async () => {
    sent = [...sent, up('edge', -8000, day(DAILY_SYNC_DAYS))];
    await sync();
    sent = [...without('edge'), up('older', -9000, day(DAILY_SYNC_DAYS + 5))];
    expect(await sync()).toMatchObject({ added: 0, deleted: 0, kept_missing: 1 });
    await aDayOlder('edge');
    await hoursLater(25);
    expect(await sync()).toMatchObject({ added: 0, deleted: 1 });
    expect(await live()).toEqual(['a', 'b', 'c', 'd']);
  });

  it('a waiting row from before those days also needs an answer with rows, which may be older ones', async () => {
    sent = [up('edge', -8000, day(DAILY_SYNC_DAYS)), up('older', -9000, day(DAILY_SYNC_DAYS + 5))];
    await sync(true);
    sent = without('edge');
    await hoursLater(25);
    // Nothing in the days of a daily sync: that says nothing about the rows in them.
    expect(await sync()).toMatchObject({ deleted: 0, kept_missing: 0, kept_empty_answer: 5 });
    await pool.query("update connection_transactions set missing_since = now() - interval '25 hours' where transaction_id = $1", [(await rowOf('edge')).id]);
    await aDayOlder('edge');
    const older = sent;
    sent = [];
    expect(await sync()).toMatchObject({ deleted: 0, kept_empty_answer: 5 });
    sent = older;
    expect(await sync()).toMatchObject({ deleted: 1, kept_empty_answer: 4 });
    expect(await live()).toEqual(['a', 'b', 'c', 'd', 'older']);
  });

  it('a row that leaves the days of a daily sync before the second answer still goes', async () => {
    sent = [...sent, up('edge', -8000, day(DAILY_SYNC_DAYS))];
    await sync(true);
    sent = without('edge');
    expect(await sync()).toMatchObject({ deleted: 0 });
    // Two days later the row is older than what a daily sync reads.
    await pool.query("update transactions set date = date - 2 where id = $1", [(await rowOf('edge')).id]);
    await pool.query("update connection_transactions set synced_date = (synced_date::date - 2) where transaction_id = $1", [(await rowOf('edge')).id]);
    await hoursLater(48);
    expect(await sync()).toMatchObject({ deleted: 1 });
    expect(await live()).not.toContain('edge');
  });
});
