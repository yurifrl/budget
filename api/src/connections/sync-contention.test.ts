/**
 * The sync next to other work on the same budget (budget-x3nm): no deadlock between two syncs, or with a person editing
 * the account, and no lookup whose cost grows with the rows already imported.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { Hono } from 'hono';
import { contracts } from '@shared/contracts/budget';
import { newId } from '@shared/id';
import { pool, withTransaction } from '../core/db';
import { dbReady } from '../core/test-gate';
import { makeOpCaller } from '../core/test-op';
import { httpOnError } from '../core/validate';
import type { IdentityUser } from '../user';
import * as store from './store';
import { syncConnectionTransactions } from './sync';
import type { AggregatedTransaction, BankAggregator } from './types';

const today = new Date().toISOString().slice(0, 10);

describe.skipIf(!dbReady)('a sync next to other work on its budget', () => {
  const userId = newId();
  let budgetId: string;

  beforeEach(async () => {
    await pool.query("insert into users (id, email, role) values ($1, $2, 'user') on conflict do nothing", [userId, `${userId.toLowerCase()}@contention.test`]);
    budgetId = newId();
    await pool.query("insert into budgets (id, name, owner_user_id) values ($1, 'contention', $2)", [budgetId, userId]);
  });
  afterEach(async () => {
    await pool.query('delete from budgets where id = $1', [budgetId]);
  });
  afterAll(async () => {
    await pool.query('delete from connections where user_id = $1', [userId]);
    await pool.query('delete from users where id = $1', [userId]);
  });

  async function bank(name: string, descriptions: string[]) {
    const connection = await store.upsertConnection({ userId, provider: 'pluggy', externalId: `it-${newId()}`, clientUserId: userId, status: 'connected', environment: 'production' });
    const accountId = newId();
    await pool.query(
      `insert into accounts (id, budget_id, name, type, account_group, connection_id, external_account_id, currency)
       values ($1, $2, $3, 'checking', 'CASH', $4, $5, 'BRL')`,
      [accountId, budgetId, name, connection.id, `up-${accountId}`],
    );
    const transactions = descriptions.map(
      (description, i): AggregatedTransaction => ({
        externalId: `${name}-${i}`,
        externalAccountId: `up-${accountId}`,
        description,
        amount: -(i + 1) * 10,
        cleared: true,
        date: today,
        currencyCode: null,
        raw: { id: `${name}-${i}`, accountId: `up-${accountId}`, description },
      }),
    );
    const aggregator = {
      environment: 'production',
      listExternalAccounts: async () => [],
      listTransactions: async () => ({ transactions, hasMore: false }),
    } as unknown as BankAggregator;
    return { accountId, connectionId: connection.id, sync: () => syncConnectionTransactions({ userId, connectionId: connection.id, aggregator }) };
  }

  it('two syncs that create the same payees in opposite order both import every row', async () => {
    const names = Array.from({ length: 60 }, (_, i) => `Shop ${i}`);
    const a = await bank('a', names);
    const b = await bank('b', [...names].reverse());
    const results = await Promise.all([a.sync(), b.sync()]);
    expect(results.map(({ added, failed }) => ({ added, failed }))).toEqual([
      { added: 60, failed: 0 },
      { added: 60, failed: 0 },
    ]);
  }, 60_000);

  it('does not deadlock with an account edit that renames and relinks at once', async () => {
    const { default: budget, ledger } = await import('../budget');
    const user: IdentityUser = { id: userId, email: 'contention@contention.test', googleSub: null, role: 'user', status: 'active' };
    const app = new Hono();
    app.onError(httpOnError);
    app.use('*', (c, next) => {
      c.set('user', user);
      return next();
    });
    app.route('/', budget);
    const op = makeOpCaller(app, contracts);
    const a = await bank('a', []);
    const identity = { document: '12345678844', documentType: 'cpf', bankCode: '341', ispb: '60701190', branch: '0001', accountNumber: '555-1', holderName: 'ANA' } as const;
    await ledger.saveBankAccountIdentity(pool, budgetId, a.accountId, identity);

    // The sync's own calls in its order, with the edit sent between its identity and balance writes.
    const edit = await withTransaction(pool, async (sync) => {
      await ledger.saveBankAccountIdentity(sync, budgetId, a.accountId, { ...identity, holderName: 'ANA SOUZA' });
      const editing = op('budget_accounts_update', {
        id: a.accountId, budget_id: budgetId, name: 'Renamed', link: { connectionId: a.connectionId, externalAccountId: 'another' },
      });
      await Bun.sleep(300);
      await ledger.applyBalanceDeltas(sync, budgetId, [{ account_id: a.accountId, cleared_delta: 1000, uncleared_delta: 0 }]);
      return { editing };
    });
    expect((await edit.editing).status).toBe(200);
  }, 20_000);

  it('finds a bank id by its key, never by reading the rows of the account', async () => {
    const seen: string[] = [];
    const { Client } = await import('pg');
    const original = Client.prototype.query;
    (Client.prototype as { query: unknown }).query = function (this: unknown, ...args: unknown[]) {
      if (typeof args[0] === 'string' && Array.isArray(args[1])) seen.push(args[0]);
      return (original as (...a: unknown[]) => unknown).apply(this, args);
    };
    const a = await bank('a', ['Shop']);
    try {
      await a.sync();
    } finally {
      (Client.prototype as { query: unknown }).query = original;
    }
    // Statistics taken while a table was still empty make the planner join these two from the wrong end, once per row.
    const lookups = seen.filter((sql) => /external_transaction_id = \$/.test(sql));
    expect(lookups.length).toBeGreaterThan(0);
    for (const sql of lookups) expect(sql).not.toMatch(/\bjoin\b/i);
  });

  it('sends the typed columns of a pull in a few statements, not some per row', async () => {
    const count = async (rows: number) => {
      const a = await bank(`n${rows}`, Array.from({ length: rows }, () => 'Shop'));
      let n = 0;
      const { Client } = await import('pg');
      const original = Client.prototype.query;
      (Client.prototype as { query: unknown }).query = function (this: unknown, ...args: unknown[]) {
        n += 1;
        return (original as (...x: unknown[]) => unknown).apply(this, args);
      };
      try {
        await a.sync();
      } finally {
        (Client.prototype as { query: unknown }).query = original;
      }
      return n;
    };
    const [small, large] = [await count(10), await count(110)];
    // Two savepoint statements, two lookups, two inserts.
    expect((large - small) / 100).toBeLessThanOrEqual(6);
  });
});
