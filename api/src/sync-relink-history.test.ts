/** An account linked to another bank account while its first, capped history import is still running (budget-cen7). */
import { afterAll, beforeEach, describe, expect, it } from 'bun:test';
import { Hono } from 'hono';

import { contracts } from '@shared/contracts/budget';
import { newId } from '@shared/id';
import budget, { findBalanceDrift } from './budget';
import { linkAccount, unlinkAccount } from './budget/store/accounts';
import { cleanupFixtures, newBudget, type BudgetFixture } from './categorize/testing';
import * as connections from './connections/store';
import { syncConnectionTransactions } from './connections/sync';
import type { AggregatedTransaction, BankAggregator, ListTransactionsInput } from './connections/types';
import { pool } from './core/db';
import { dbReady } from './core/test-gate';
import { makeOpCaller } from './core/test-op';
import { httpOnError } from './core/validate';
import type { IdentityUser } from './user';

/** One row a day; the first pull gets further back than the 30 days every later sync reads, and not to the end. */
const DAYS = 120;
const CAP = 50;
const day = (ago: number) => new Date(Date.now() - ago * 86_400_000).toISOString().slice(0, 10);

describe.skipIf(!dbReady)('a relink during the history import (budget-cen7)', () => {
  let b: BudgetFixture;
  let connectionId: string;
  let upstream: Record<string, AggregatedTransaction[]>;

  /** The rows of a bank account, newest first. `price` tells the rows of two accounts apart. */
  const history = (account: string, price: number): AggregatedTransaction[] =>
    Array.from({ length: DAYS }, (_, i) => {
      const id = `${account}-${i}`;
      const amount = -(price + i * 1000);
      const description = `Shop ${price + i}`;
      return {
        externalId: id,
        externalAccountId: account,
        description,
        amount,
        cleared: true,
        date: day(i),
        currencyCode: null,
        raw: { id, accountId: account, description, date: `${day(i)}T12:00:00.000Z`, amount: amount / 1000 },
      };
    });
  const aggregator = {
    environment: 'production',
    listExternalAccounts: async () => [],
    listAccountIdentities: async () => [],
    listTransactions: async (account: string, { from, to, maxResults = Infinity, cursor }: ListTransactionsInput) => {
      const all = upstream[account]!;
      // As the adapter does: a cursor the bank does not know starts again at the newest row, and `to` bounds it.
      const rows = all
        .slice(all.findIndex((t) => t.externalId === cursor) + 1)
        .filter((t) => (!from || t.date >= from) && (!to || t.date <= to));
      const transactions = structuredClone(rows.slice(0, maxResults));
      const last = transactions.at(-1);
      const hasMore = rows.length > transactions.length;
      return { transactions, hasMore, cursor: hasMore ? last!.externalId : null, oldestDate: last?.date ?? null };
    },
  } as unknown as BankAggregator;
  const sync = async (duringPull?: () => Promise<void>, onProgress?: () => void) => {
    let pulled = false;
    const result = await syncConnectionTransactions({
      userId: b.userId,
      connectionId,
      aggregator,
      fullImportMaxRows: CAP,
      // Called after the pull, and once more inside the write transaction.
      beforeCommit: async () => {
        if (!pulled) await duringPull?.();
        pulled = true;
      },
      onProgress: () => void (pulled && onProgress?.()),
    });
    expect(result.failed).toBe(0);
    expect(await findBalanceDrift(pool, b.budgetId)).toEqual([]);
    return result;
  };
  const link = (external: string) => linkAccount(pool, b.accountId, connectionId, external, 'Bank');
  const point = async () =>
    (await pool.query('select cursor, before_date::text as before_date, rows_pulled from connection_account_backfill where account_id = $1', [b.accountId])).rows[0];
  /** Bank ids of the live rows. */
  const live = async () =>
    (
      await pool.query<{ id: string }>(
        `select s.external_transaction_id as id from connection_transactions s join transactions t on t.id = s.transaction_id
          where t.account_id = $1 and not t.deleted`,
        [b.accountId],
      )
    ).rows.map((r) => r.id);
  const liveOf = async (account: string) => (await live()).filter((id) => id.startsWith(`${account}-`)).length;
  /** Every sync the rest of the import needs, and one more that finds nothing. */
  const finish = async () => {
    for (let i = 0; i < 4 && (await point()); i += 1) await sync();
    expect(await point()).toBeUndefined();
    expect((await sync()).added).toBe(0);
  };

  beforeEach(async () => {
    b = await newBudget('relink');
    connectionId = (
      await connections.upsertConnection({
        userId: b.userId,
        provider: 'pluggy',
        externalId: `item-${newId()}`,
        clientUserId: b.userId,
        status: 'connected',
        environment: 'production',
      })
    ).id;
    await pool.query('update connections set sync_window_days = 0 where id = $1', [connectionId]);
    await pool.query("update accounts set currency = 'BRL' where id = $1", [b.accountId]);
    upstream = { old: history('old', 1_000_000), new: history('new', 5_000_000) };
    await link('old');
    expect((await sync()).added).toBe(CAP);
    expect(await point()).toEqual({ cursor: `old-${CAP - 1}`, before_date: day(CAP - 1), rows_pulled: CAP });
  });
  afterAll(cleanupFixtures);

  it('reads the new bank account from the start, without a gap', async () => {
    await link('new');
    await finish();
    expect(await liveOf('new')).toBe(DAYS);
    expect(await liveOf('old')).toBe(CAP);
  });

  it('also when it is linked while a sync is pulling the old one', async () => {
    await sync(() => link('new').then(() => undefined));
    await finish();
    expect(await liveOf('new')).toBe(DAYS);
  });

  it('a link sent while a sync writes the rows waits for it or is refused, and the new history gets complete', async () => {
    const app = new Hono();
    app.onError(httpOnError);
    app.use('*', (c, next) => {
      c.set('user', { id: b.userId, email: 'relink@syscd.local', googleSub: null, role: 'user', status: 'active' } satisfies IdentityUser);
      return next();
    });
    app.route('/', budget);
    const op = makeOpCaller(app, contracts);
    const relink = () => op('budget_accounts_update', { id: b.accountId, budget_id: b.budgetId, link: { connectionId, externalAccountId: 'new' } });
    let calls = 0;
    let answer: ReturnType<typeof relink> | undefined;
    await sync(undefined, () => {
      calls += 1;
      if (calls === 5) answer = relink();
    });
    const { status, json } = await answer!;
    // 409: the sync took longer than a person is made to wait.
    if (status === 409) {
      expect(json).toMatchObject({ code: 'bank_sync_running' });
      expect((await relink()).status).toBe(200);
    } else expect(status).toBe(200);
    expect(await point()).toMatchObject({ cursor: null, rows_pulled: 0 });
    await finish();
    expect(await liveOf('new')).toBe(DAYS);
  });

  it('the same bank connected again: the history gets complete, each payment once', async () => {
    upstream.new = upstream.old!.map((t) => {
      const id = t.externalId.replace('old', 'new');
      return { ...t, externalId: id, externalAccountId: 'new', raw: { ...(t.raw as object), id, accountId: 'new' } };
    });
    await link('new');
    await finish();
    expect(await live()).toHaveLength(DAYS);
    expect(await liveOf('new')).toBe(DAYS);
  });

  it('unlinked and linked to the same bank account again: the history gets complete, each payment once', async () => {
    await unlinkAccount(pool, b.accountId);
    await link('old');
    await finish();
    expect(await live()).toHaveLength(DAYS);
  });

  it('saving the link it already has does not start over', async () => {
    const before = await point();
    await link('old');
    expect(await point()).toEqual(before);
  });
});
