/** What a person does to a budget while one of its bank syncs is writing (budget-x3nm): neither side may deadlock or lose rows. */
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { Hono } from 'hono';
import { Client } from 'pg';

import { contracts } from '@shared/contracts/budget';
import { contracts as categorizeContracts } from '@shared/contracts/categorize';
import { newId } from '@shared/id';
import budget, { ledger } from './budget';
import { replayWeight } from './categorize/group-store';
import categorize from './categorize/router';
import { pool, withTransaction } from './core/db';
import { dbReady } from './core/test-gate';
import { makeOpCaller } from './core/test-op';
import { httpOnError } from './core/validate';
import type { IdentityUser } from './user';
import * as store from './connections/store';
import { syncConnectionTransactions } from './connections/sync';
import type { AggregatedTransaction, BankAggregator } from './connections/types';

const today = new Date().toISOString().slice(0, 10);

describe.skipIf(!dbReady)('a person acting during a bank sync', () => {
  const userId = newId();
  const user: IdentityUser = { id: userId, email: 'actions@actions.test', googleSub: null, role: 'user', status: 'active' };
  const app = new Hono();
  app.onError(httpOnError);
  app.use('*', (c, next) => {
    c.set('user', user);
    return next();
  });
  app.route('/', budget);
  app.route('/categorize', categorize);
  const op = makeOpCaller(app, [...contracts, ...categorizeContracts]);
  let budgetId: string;

  beforeEach(async () => {
    await pool.query("insert into users (id, email, role) values ($1, $2, 'user') on conflict do nothing", [userId, user.email]);
    budgetId = newId();
    await pool.query("insert into budgets (id, name, owner_user_id) values ($1, 'actions', $2)", [budgetId, userId]);
  });
  afterEach(async () => {
    await pool.query('delete from budgets where id = $1', [budgetId]);
  });
  afterAll(async () => {
    await pool.query('delete from connections where user_id = $1', [userId]);
    await pool.query('delete from users where id = $1', [userId]);
  });

  const names = (n: number) => Array.from({ length: n }, (_, i) => `Shop ${i}`);

  /** Linked accounts of one connection, a list of rows each, and their sync; `at.row` runs once when the sync has written that many rows, `at.commit` just before COMMIT. */
  async function bank(...pulls: string[][]) {
    const connection = await store.upsertConnection({ userId, provider: 'pluggy', externalId: `it-${newId()}`, clientUserId: userId, status: 'connected', environment: 'production' });
    const accountIds: string[] = [];
    const pulled: string[] = [];
    const rowsOf = new Map<string, AggregatedTransaction[]>();
    for (const descriptions of pulls) {
      const id = newId();
      accountIds.push(id);
      await pool.query(
        `insert into accounts (id, budget_id, name, type, account_group, connection_id, external_account_id, currency)
         values ($1, $2, $1, 'checking', 'CASH', $3, $4, 'BRL')`,
        [id, budgetId, connection.id, `up-${id}`],
      );
      rowsOf.set(
        `up-${id}`,
        descriptions.map((description, i) => ({
          externalId: `${id}-${i}`,
          externalAccountId: `up-${id}`,
          description,
          amount: -(i + 1) * 10,
          cleared: true,
          date: today,
          currencyCode: null,
          raw: { id: `${id}-${i}`, accountId: `up-${id}`, description },
        })),
      );
    }
    const accountId = accountIds[0]!;
    const aggregator = {
      environment: 'production',
      listExternalAccounts: async () => [],
      listTransactions: async (id: string) => {
        const first = pulled.push(id.slice('up-'.length)) === 1;
        const rows = rowsOf.get(id)!;
        return { transactions: first ? rows.filter((t) => t.description !== 'Brand new') : rows, hasMore: false };
      },
    } as unknown as BankAggregator;
    const sync = (at: { row?: [number, () => void]; commit?: () => void; writeLockTimeout?: '200ms' } = {}) => {
      let rows = 0;
      let checks = 0;
      return syncConnectionTransactions({
        userId,
        connectionId: connection.id,
        aggregator,
        ...(at.writeLockTimeout ? { writeLockTimeout: at.writeLockTimeout } : {}),
        onProgress: () => {
          if (at.row && ++rows === at.row[0]) at.row[1]();
        },
        beforeCommit: async () => {
          if (at.commit && ++checks === 2) {
            at.commit();
            await Bun.sleep(400);
          }
        },
      });
    };
    return { accountId, accountIds, pulled, connectionId: connection.id, sync };
  }
  /** Runs `act` during a sync of `a`, and returns its response with what the sync did. */
  async function during(a: Awaited<ReturnType<typeof bank>>, when: 'row' | 'commit', act: () => ReturnType<typeof op>, row = 20) {
    let acting: ReturnType<typeof op> | undefined;
    const go = () => void (acting = act());
    const { added, failed } = await a.sync(when === 'row' ? { row: [row, go] } : { commit: go });
    return { added, failed, status: (await acting!).status };
  }
  const balance = async (id: string) =>
    (await pool.query('select cleared_balance + uncleared_balance as working, (select sum(amount) from transactions where account_id = $1 and not deleted)::bigint as ledger from accounts where id = $1', [id])).rows[0];
  /** Another connection holds the budget's import lock while `act` runs. */
  const whileLocked = <T>(act: () => Promise<T>) =>
    withTransaction(pool, async (client) => {
      await ledger.lockBudgetImportWrites(client, [budgetId], 'exclusive');
      return act();
    });

  const backup = () => ({ budget_id: budgetId, format_version: 2, groups: [], categories: [], accounts: [], transactions: [], assignments: [] });
  const add = (accountId: string, fields: Record<string, unknown> = {}) =>
    op('budget_transactions_create', {
      budget_id: budgetId,
      txn: { account_id: accountId, date: today, payee: 'By hand', category_id: null, memo: '', outflow: 1000, inflow: 0, cleared: 'uncleared', approved: true, flag: null, repeat: 'never', ...fields },
    });
  const statement = (accountId: string, payees: string[]) =>
    op('budget_transactions_bulk_import', {
      budget_id: budgetId,
      account_id: accountId,
      txns: payees.map((payee, i) => ({ date: today, payee, memo: '', outflow: (i + 1) * 10, inflow: 0, category_id: null })),
    });
  async function manualAccount() {
    const id = newId();
    await pool.query("insert into accounts (id, budget_id, name, type, account_group) values ($1, $2, 'Manual', 'checking', 'CASH')", [id, budgetId]);
    return id;
  }

  it('imports a statement with the same new payees in another order: both keep every row', async () => {
    const a = await bank(names(120));
    const other = await manualAccount();
    expect(await during(a, 'row', () => statement(other, names(120).reverse()))).toEqual({ added: 120, failed: 0, status: 201 });
    expect((await pool.query('select count(*)::int as n from transactions where account_id = $1', [other])).rows[0].n).toBe(120);
  }, 180_000);

  it('adds a transaction to the account being synced: neither is rolled back', async () => {
    const a = await bank(names(600));
    expect(await during(a, 'row', () => add(a.accountId))).toEqual({ added: 600, failed: 0, status: 201 });
    const { working, ledger: sum } = await balance(a.accountId);
    expect(working).toBe(sum);
    expect(sum).toBe(-(600 * 601 * 10) / 2 - 1000);
  }, 60_000);

  it('adds a transaction to an account the sync is done with, with a new payee the next account also has', async () => {
    const rows = [...names(150), 'Brand new'];
    const a = await bank(rows, rows);
    // The first account to be pulled is the first to be written; its own 'Brand new' is taken out so only the second has it.
    const first = () => a.pulled[0]!;
    const res = await during(a, 'row', () => add(first(), { payee: 'Brand new' }), 200);
    expect(res).toEqual({ added: 301, failed: 0, status: 201 });
    const { working, ledger: sum } = await balance(first());
    expect(working).toBe(sum);
  }, 60_000);

  it('adds the first transfer between two accounts of the syncing connection', async () => {
    const a = await bank(names(150), names(150));
    // The higher id first: the sync, which takes the accounts in id order, then holds the lower one while the person holds this one.
    const [to, from] = [...a.accountIds].sort((x, y) => (x < y ? -1 : 1));
    const payee = (await pool.query("insert into payees (budget_id, name, transfer_account_id) values ($1, 'To the other', $2) returning id", [budgetId, to])).rows[0].id;
    await pool.query('update accounts set transfer_payee_id = $1 where id = $2', [payee, to]);
    expect(await during(a, 'row', () => add(from!, { payee: '', payee_id: payee }))).toEqual({ added: 300, failed: 0, status: 201 });
    for (const id of a.accountIds) {
      const { working, ledger: sum } = await balance(id);
      expect(working).toBe(sum);
    }
  }, 60_000);

  it('teaches a payee the sync also uses its category, on a new and on an edited transaction', async () => {
    const category = newId();
    await pool.query("with g as (insert into category_groups (budget_id, name) values ($1, 'G') returning id) insert into categories (id, budget_id, group_id, name) select $2, $1, id, 'Food' from g", [budgetId, category]);
    const payeeId = async (name: string) => (await pool.query('insert into payees (budget_id, name) values ($1, $2) returning id', [budgetId, name])).rows[0].id as string;
    const [created, edited] = [await payeeId('Shop 0'), await payeeId('Shop 1')];
    const a = await bank(names(300));
    const row = (await add(a.accountId, { payee: '', payee_id: edited })).json.id as string;
    const b = await bank(names(300));
    expect(await during(a, 'row', () => add(a.accountId, { payee: '', payee_id: created, category_id: category }))).toEqual({ added: 300, failed: 0, status: 201 });
    await pool.query("update transactions set account_id = $1 where id = $2", [b.accountId, row]);
    const edit = () => op('budget_transactions_update', { budget_id: budgetId, id: row, patch: { category_id: category, outflow: 2000, inflow: 0 } });
    const res = await during(b, 'row', edit);
    expect(res).toMatchObject({ added: 300, failed: 0 });
    expect(res.status).toBeLessThan(300);
    expect((await pool.query('select count(*)::int as n from payees where id = any($1) and default_category_id = $2', [[created, edited], category])).rows[0].n).toBe(2);
  }, 60_000);

  it('restores a backup while a sync starts: the sync finds its account gone and reports no failed row', async () => {
    const a = await bank(names(300));
    const restoring = op('budget_restore', { ...backup(), accounts: [{ name: 'Old' }], transactions: names(800).map((payee) => ({ accountIndex: 0, categoryIndex: null, transferPeerIndex: null, date: today, payee, memo: '', outflow: 10, inflow: 0, cleared: 'cleared', flag: '' })) });
    await Bun.sleep(60);
    expect(await a.sync()).toMatchObject({ added: 0, failed: 0 });
    expect((await restoring).status).toBe(201);
  }, 60_000);

  it('renames an account just before the sync commits', async () => {
    const a = await bank(names(3));
    expect(await during(a, 'commit', () => op('budget_accounts_update', { id: a.accountId, budget_id: budgetId, name: 'Renamed' }))).toEqual({ added: 3, failed: 0, status: 200 });
  }, 20_000);

  it('renames and relinks an account without an identity row just before the sync commits', async () => {
    const a = await bank(names(3));
    const edit = () => op('budget_accounts_update', { id: a.accountId, budget_id: budgetId, name: 'Renamed', link: { connectionId: a.connectionId, externalAccountId: 'other' } });
    expect(await during(a, 'commit', edit)).toEqual({ added: 3, failed: 0, status: 200 });
  }, 20_000);

  it('renames an account while another edit moves its balance', async () => {
    const id = await manualAccount();
    const { renaming } = await withTransaction(pool, async (client) => {
      await ledger.applyBalanceDeltas(client, budgetId, [{ account_id: id, cleared_delta: 1000, uncleared_delta: 0 }]);
      const started = op('budget_accounts_update', { id, budget_id: budgetId, name: 'Renamed' });
      await Bun.sleep(300);
      return { renaming: started };
    });
    expect((await renaming).status).toBe(200);
  }, 20_000);

  it('deletes the account while it syncs', async () => {
    const a = await bank(names(600));
    await pool.query('update accounts set closed = true where id = $1', [a.accountId]);
    expect(await during(a, 'row', () => op('budget_accounts_delete', { id: a.accountId, budget_id: budgetId }))).toMatchObject({ failed: 0, status: 204 });
    expect((await pool.query('select count(*)::int as n from transactions where account_id = $1 and not deleted', [a.accountId])).rows[0].n).toBe(0);
  }, 60_000);

  it('reconciles the account while it syncs', async () => {
    const a = await bank(names(600));
    await a.sync();
    const res = await during(a, 'row', () => op('budget_accounts_reconcile', { id: a.accountId, budget_id: budgetId, stated_balance: 0, reconcile_all: true }));
    expect(res.failed).toBe(0);
    expect(res.status).toBeLessThan(300);
    const { working, ledger: sum } = await balance(a.accountId);
    expect(working).toBe(sum);
  }, 60_000);

  it('answers 409 bank_sync_running, and writes nothing, when the sync takes too long', async () => {
    const id = await manualAccount();
    const answers = await whileLocked(() =>
      Promise.all([
        statement(id, ['Late']),
        op('budget_accounts_update', { id, budget_id: budgetId, name: 'Late' }),
        op('budget_duplicates_dismiss', { budget_id: budgetId, reconciliation_id: newId(), bank_transaction_id: newId() }),
        op('budget_duplicates_keep_bank_row', { budget_id: budgetId, reconciliation_id: newId(), bank_transaction_id: newId() }),
        op('budget_duplicates_undo', { budget_id: budgetId, step_id: newId() }),
        op('budget_restore', backup()),
        op('budget_transfers_link', { budget_id: budgetId, links: [{ transaction_id: newId(), counterpart_id: newId() }] }),
        op('budget_transfers_unlink', { budget_id: budgetId, transaction_ids: [newId()] }),
        op('categorize_group_undo', { budget_id: budgetId, run_id: newId() }),
      ]),
    );
    expect(answers.map(({ status, json }) => [status, json?.code])).toEqual(answers.map(() => [409, 'bank_sync_running']));
    expect((await pool.query('select name, (select count(*)::int from transactions where account_id = $1) as rows from accounts where id = $1', [id])).rows[0]).toEqual({ name: 'Manual', rows: 0 });
  }, 20_000);

  it('a background job waits for a sync as long as another sync would', async () => {
    const limits: string[] = [];
    const original = Client.prototype.query;
    (Client.prototype as { query: unknown }).query = function (this: unknown, ...args: unknown[]) {
      const limit = typeof args[0] === 'string' && /lock_timeout = '(.+)'/.exec(args[0]);
      if (limit) limits.push(limit[1]!);
      return (original as (...x: unknown[]) => unknown).apply(this, args);
    };
    try {
      await replayWeight(pool, budgetId, newId());
      await (await bank(names(1))).sync();
    } finally {
      (Client.prototype as { query: unknown }).query = original;
    }
    expect(limits).toEqual(['5min', '5min']);
  });

  it('a sync gives up waiting for the write lock, and works again later', async () => {
    const a = await bank(names(3));
    const late = await whileLocked(() => a.sync({ writeLockTimeout: '200ms' }).then(() => null, (err: { status?: number }) => err));
    expect(late?.status).toBe(409);
    expect(await a.sync()).toMatchObject({ added: 3, failed: 0 });
  }, 20_000);
});

describe.skipIf(!dbReady)('a transaction left open', () => {
  it('is ended by the server after a while, so a dead worker cannot keep a lock', async () => {
    expect((await pool.query("select setting::int as ms from pg_settings where name = 'idle_in_transaction_session_timeout'")).rows[0].ms).toBe(120_000);
  });

  it('fails its own work and not the process', async () => {
    const failed = await withTransaction(pool, async (client) => {
      await client.query("set local idle_in_transaction_session_timeout = '100ms'");
      await Bun.sleep(400);
      await client.query('select 1');
    }).then(() => null, (err: Error) => err);
    expect(failed).toBeInstanceOf(Error);
    expect((await pool.query('select 1 as ok')).rows[0].ok).toBe(1);
  });
});
