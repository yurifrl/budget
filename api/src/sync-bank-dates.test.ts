/**
 * A bank may give a payment another date when it posts, so that it leaves the days a sync reads while the stored row is still in
 * them (budget-4dhh). The bank still has it: it is not withdrawn. The fake answers for the days it is asked for, as the adapter does.
 */
import { afterAll, beforeEach, describe, expect, it } from 'bun:test';

import { newId } from '@shared/id';
import { findBalanceDrift } from './budget';
import { cleanupFixtures, newAccount, newBudget, type BudgetFixture } from './categorize/testing';
import * as connections from './connections/store';
import { aDayLater } from './connections/testing';
import { AggregatorError } from './connections/errors';
import { DAILY_SYNC_DAYS, syncConnectionTransactions } from './connections/sync';
import type { BankAggregator, ListTransactionsInput } from './connections/types';
import { pool } from './core/db';
import { dbReady } from './core/test-gate';

const day = (ago: number) => new Date(Date.now() - ago * 86_400_000).toISOString().slice(0, 10);
const AMOUNTS = { stays: -700, moved: -800, other: -100 };

describe.skipIf(!dbReady)('a bank row that gets another date (budget-4dhh)', () => {
  let b: BudgetFixture;
  let elsewhere: string;
  let connectionId: string;
  /** What the bank has: how many days ago each row is. */
  let bank: Record<string, number>;
  /** The bank stops before it has sent everything it was asked for. */
  let cutShort: boolean;
  /** What a request fails with, by the first day it asks for; undefined: it does not. */
  let failure: (from: string | undefined) => Error | 'never answers' | undefined;
  let requests: number;
  /** The bank gives a first page before it fails. */
  let firstPage: boolean;

  const sync = async (ignoreWatermark = false, upstreamTimeoutMs?: number) => {
    const result = await syncConnectionTransactions({
      userId: b.userId,
      connectionId,
      ignoreWatermark,
      ...(upstreamTimeoutMs ? { upstreamTimeoutMs } : {}),
      aggregator: {
        environment: 'production',
        listExternalAccounts: async () => [],
        listAccountIdentities: async () => [],
        listTransactions: async (account: string, { from, to, onPage }: ListTransactionsInput) => {
          requests += 1;
          if (firstPage) onPage?.();
          const fault = failure(from);
          if (fault === 'never answers') return new Promise<never>(() => undefined);
          if (fault) throw fault;
          return {
            transactions: Object.entries(bank)
              .map(([id, ago]) => ({ id, date: day(ago), amount: AMOUNTS[id as keyof typeof AMOUNTS] ?? -50 }))
              .filter(({ date }) => (!from || date >= from) && (!to || date <= to))
              .map(({ id, date, amount }) => ({
                externalId: id,
                externalAccountId: account,
                description: `Shop ${id}`,
                amount,
                cleared: true,
                date,
                currencyCode: null,
                raw: { id, accountId: account, description: `Shop ${id}`, date: `${date}T12:00:00.000Z`, amount: amount / 1000 },
              })),
            hasMore: cutShort,
          };
        },
      } as unknown as BankAggregator,
    });
    expect(result.failed).toBe(0);
    expect(await findBalanceDrift(pool, b.budgetId)).toEqual([]);
    return result;
  };
  const live = async () =>
    (
      await pool.query<{ id: string }>(
        `select s.external_transaction_id as id from connection_transactions s join transactions t on t.id = s.transaction_id
          where t.budget_id = $1 and not t.deleted order by 1`,
        [b.budgetId],
      )
    ).rows.map((r) => r.id);
  /** Two rows of one day; one of them is moved to another account. */
  const start = async (ago: number) => {
    bank = { stays: ago, moved: ago, other: 5 };
    await sync();
    const { rows } = await pool.query<{ id: string }>("select id from transactions where budget_id = $1 and import_id = 'pluggy:moved'", [b.budgetId]);
    await pool.query('update transactions set account_id = $1 where id = $2', [elsewhere, rows[0]!.id]);
    for (const [account, sign] of [[b.accountId, -1], [elsewhere, 1]] as const)
      await pool.query('update accounts set cleared_balance = cleared_balance + $2 where id = $1', [account, sign * AMOUNTS.moved]);
  };

  beforeEach(async () => {
    b = await newBudget('dates');
    cutShort = false;
    failure = () => undefined;
    requests = 0;
    firstPage = true;
    elsewhere = await newAccount(b.budgetId, 'Elsewhere');
    connectionId = (
      await connections.upsertConnection({ userId: b.userId, provider: 'pluggy', externalId: `item-${newId()}`, clientUserId: b.userId, status: 'connected', environment: 'production' })
    ).id;
    await pool.query('update connections set sync_window_days = 0 where id = $1', [connectionId]);
    await pool.query("update accounts set connection_id = $1, external_account_id = $2, currency = 'BRL' where id = $3", [connectionId, `B-${newId()}`, b.accountId]);
  });
  afterAll(cleanupFixtures);

  for (const [what, was, now] of [
    ['before the days a sync reads', DAILY_SYNC_DAYS - 2, DAILY_SYNC_DAYS + 1],
    ['many days before them', DAILY_SYNC_DAYS - 15, DAILY_SYNC_DAYS + 10],
    ['in the future', 0, -3],
  ] as const)
    it(`stays when its new date is ${what}, moved to another account or not`, async () => {
      await start(was);
      bank = { ...bank, stays: now, moved: now };
      for (let n = 0; n < 2; n += 1) expect(await sync()).toMatchObject({ added: 0, deleted: 0 });
      expect(await sync(true)).toMatchObject({ added: 0, deleted: 0 });
      expect(await live()).toEqual(['moved', 'other', 'stays']);
    });

  it('stays through 40 daily syncs when the bank dates it earlier, and a re-import keeps it too', async () => {
    await start(4);
    bank = { ...bank, stays: 13, moved: 13 };
    for (let n = 0; n < 40; n += 1) {
      expect(await sync(), `day ${n}`).toMatchObject({ deleted: 0 });
      await pool.query('update transactions set date = date - 1 where budget_id = $1', [b.budgetId]);
      await pool.query('update connection_transactions set synced_date = synced_date - 1 where budget_id = $1', [b.budgetId]);
      bank = { ...Object.fromEntries(Object.entries(bank).map(([id, ago]) => [id, ago + 1])), [`day${n}`]: 0 };
    }
    expect(await sync(true)).toMatchObject({ deleted: 0 });
    expect(await live()).toEqual(expect.arrayContaining(['moved', 'stays']));
  }, 60_000);

  for (const ago of [3, DAILY_SYNC_DAYS - 1])
    it(`goes with the second answer without it when the bank withdraws it ${ago} days after its date, moved or not`, async () => {
      await start(ago);
      bank = { other: 5 };
      expect(await sync()).toMatchObject({ added: 0, deleted: 0, kept_missing: 2 });
      await aDayLater(b.budgetId);
      expect(await sync()).toMatchObject({ added: 0, deleted: 2 });
      expect(await live()).toEqual(['other']);
    });

  it('an answer that is cut short deletes nothing, and its rows of the period are imported', async () => {
    await start(3);
    bank = { other: 5, fresh: 1 };
    cutShort = true;
    expect(await sync()).toMatchObject({ added: 1, deleted: 0 });
    expect(await live()).toEqual(['fresh', 'moved', 'other', 'stays']);
    cutShort = false;
    // Nor does it count as the first of the two answers without them.
    expect(await sync()).toMatchObject({ added: 0, deleted: 0, kept_missing: 2 });
    await aDayLater(b.budgetId);
    expect(await sync()).toMatchObject({ added: 0, deleted: 2 });
  });

  const outside = (from: string | undefined) => from === undefined || from < day(DAILY_SYNC_DAYS);
  for (const [what, fault] of [
    ['fail', new Error('page 3 failed')],
    ['fail at the bank', new AggregatorError('transient', 'bad gateway')],
    ['are too slow', 'never answers'],
  ] as const)
    it(`when only the days before the period ${what}, the period comes in and nothing is deleted`, async () => {
      await start(3);
      bank = { other: 5, fresh: 1 };
      failure = (from) => (outside(from) ? fault : undefined);
      expect(await sync(false, 300)).toMatchObject({ added: 1, deleted: 0 });
      expect(await live()).toEqual(['fresh', 'moved', 'other', 'stays']);
      failure = () => undefined;
      // Such an answer is not the first of the two without them either.
      expect(await sync()).toMatchObject({ added: 0, deleted: 0, kept_missing: 2 });
      await aDayLater(b.budgetId);
      expect(await sync()).toMatchObject({ added: 0, deleted: 2 });
    });

  it('when the period fails too the sync fails, and a bank that is down or refuses us is not asked again', async () => {
    await start(3);
    for (const [kind, page, times] of [['transient', true, 2], ['transient', false, 1], ['rate_limited', true, 1], ['auth', true, 1]] as const) {
      requests = 0;
      firstPage = page;
      failure = () => new AggregatorError(kind, `refused: ${kind}`);
      await expect(sync()).rejects.toThrow(`refused: ${kind}`);
      expect(requests).toBe(times);
    }
    requests = 0;
    firstPage = false;
    failure = () => 'never answers';
    await expect(sync(false, 300)).rejects.toThrow('timed out');
    expect(requests).toBe(1);
    expect(await live()).toEqual(['moved', 'other', 'stays']);
    // The next good sync goes on.
    failure = () => undefined;
    bank = { ...bank, fresh: 1 };
    expect(await sync()).toMatchObject({ added: 1, deleted: 0 });
  });

  it('a row the person deleted stays deleted when the bank dates it before the period', async () => {
    await start(DAILY_SYNC_DAYS - 2);
    await pool.query("update transactions set deleted = true where budget_id = $1 and import_id = 'pluggy:stays'", [b.budgetId]);
    await pool.query('update accounts set cleared_balance = cleared_balance - $2 where id = $1', [b.accountId, AMOUNTS.stays]);
    bank = { ...bank, stays: DAILY_SYNC_DAYS + 2, moved: DAILY_SYNC_DAYS + 2 };
    for (const reimport of [false, true]) expect(await sync(reimport)).toMatchObject({ added: 0, deleted: 0 });
    expect(await live()).toEqual(['moved', 'other']);
  });

  it('nothing is imported from the days before or after the period', async () => {
    await start(3);
    bank = { ...bank, older: DAILY_SYNC_DAYS + 5, future: -5 };
    expect(await sync()).toMatchObject({ added: 0, updated: 0, deleted: 0 });
    // Its day comes: it is imported then.
    bank = { ...bank, future: 0 };
    expect(await sync()).toMatchObject({ added: 1 });
    expect(await live()).toEqual(['future', 'moved', 'other', 'stays']);
  });
});
