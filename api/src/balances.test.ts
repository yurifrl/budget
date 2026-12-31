/** Every stored account balance equals a sum of its transactions, whoever writes at the same time (budget-zrgt). */
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { Hono } from 'hono';

import { contracts } from '@shared/contracts/budget';
import { contracts as connectionContracts } from '@shared/contracts/connections';
import { newId } from '@shared/id';
import budget, { findBalanceDrift, findUnequalTransfers } from './budget';
import connections from './connections';
import { pool, withTransaction } from './core/db';
import { dbReady } from './core/test-gate';
import { blockedOrDone, interceptQueries } from './core/test-order';
import { makeOpCaller } from './core/test-op';
import { httpOnError } from './core/validate';
import type { IdentityUser } from './user';
import * as store from './connections/store';
import { syncConnectionTransactions } from './connections/sync';
import { aDayLater } from './connections/testing';
import type { AggregatedTransaction, BankAggregator } from './connections/types';

const today = new Date().toISOString().slice(0, 10);
const LATER = `${Number(today.slice(0, 4)) + 1}-02-01`;

/** `act` runs once, around the first promise query that matches `text` (and names `value` in its parameters). */
let hook: { text: RegExp; value?: string; when: 'before' | 'after'; act: () => Promise<void> } | null = null;

describe.skipIf(!dbReady)('account balances', () => {
  const userId = newId();
  const user: IdentityUser = { id: userId, email: 'balances@balances.test', googleSub: null, role: 'user', status: 'active' };
  const app = new Hono();
  app.onError(httpOnError);
  app.use('*', (c, next) => {
    c.set('user', user);
    return next();
  });
  app.route('/', budget);
  app.route('/connections', connections);
  const op = makeOpCaller(app, [...contracts, ...connectionContracts]);
  type Answer = ReturnType<typeof op>;
  let budgetId: string;
  let restoreQueries: () => void;

  beforeEach(async () => {
    hook = null;
    restoreQueries = interceptQueries((sql, values) => {
      const h = hook;
      if (!h || !h.text.test(sql) || (h.value && !JSON.stringify(values).includes(h.value))) return undefined;
      hook = null;
      return { [h.when]: h.act };
    });
    await pool.query("insert into users (id, email, role) values ($1, $2, 'user') on conflict do nothing", [userId, user.email]);
    budgetId = newId();
    await pool.query("insert into budgets (id, name, owner_user_id) values ($1, 'balances', $2)", [budgetId, userId]);
  });
  afterEach(async () => {
    restoreQueries();
    await pool.query('delete from budgets where id = $1', [budgetId]);
  });
  afterAll(async () => {
    await pool.query('delete from connections where user_id = $1', [userId]);
    await pool.query('delete from users where id = $1', [userId]);
  });

  let accounts = 0;
  const account = async () => (await op('budget_accounts_create', { budget_id: budgetId, name: `Account ${++accounts}`, type: 'checking', on_budget: true, balance: 0 })).json.id as string;
  const transferPayee = async (id: string) => (await pool.query('select transfer_payee_id as p from accounts where id = $1', [id])).rows[0].p as string;
  const names = (n: number, prefix = 'Shop') => Array.from({ length: n }, (_, i) => `${prefix} ${i}`);
  const add = (accountId: string, fields: Record<string, unknown> = {}) =>
    op('budget_transactions_create', {
      budget_id: budgetId,
      txn: { account_id: accountId, date: today, payee: 'By hand', category_id: null, memo: '', outflow: 1000, inflow: 0, cleared: 'uncleared', approved: true, flag: null, repeat: 'never', ...fields },
    });
  const edit = (id: string, patch: Record<string, unknown>) => op('budget_transactions_update', { budget_id: budgetId, id, patch });
  const drift = () => findBalanceDrift(pool, budgetId);
  const unequal = () => findUnequalTransfers(pool, budgetId);

  /** Accounts of one connection with the rows their bank sends (change `sent` between syncs). */
  async function bank(...lists: string[][]) {
    const connection = await store.upsertConnection({ userId, provider: 'pluggy', externalId: `it-${newId()}`, clientUserId: userId, status: 'connected', environment: 'production' });
    const ids: string[] = [];
    const sent = new Map<string, AggregatedTransaction[]>();
    for (const list of lists) {
      const id = await account();
      ids.push(id);
      await pool.query("update accounts set connection_id = $2, external_account_id = $3, currency = 'BRL' where id = $1", [id, connection.id, `up-${id}`]);
      sent.set(
        id,
        list.map((description, i) => ({ externalId: `${id}-${i}`, externalAccountId: `up-${id}`, description, amount: -(i + 1) * 10, cleared: true, date: today, currencyCode: null, raw: { id: `${id}-${i}`, description } })),
      );
    }
    const aggregator = {
      environment: 'production',
      listExternalAccounts: async () => [],
      listTransactions: async (id: string) => ({ transactions: (sent.get(id.slice('up-'.length)) ?? []).map((t) => ({ ...t, raw: { ...t.raw, accountId: id } })), hasMore: false }),
    } as unknown as BankAggregator;
    /** `act` starts when the sync has written `row` rows. */
    const sync = (row = 0, act: () => void = () => {}) => {
      let rows = 0;
      return syncConnectionTransactions({ userId, connectionId: connection.id, aggregator, onProgress: () => void (++rows === row && act()) });
    };
    return { ids, id: ids[0]!, sent, connectionId: connection.id, sync };
  }
  const rowOf = async (accountId: string, i: number) => (await pool.query('select id from transactions where account_id = $1 and import_id = $2', [accountId, `pluggy:${accountId}-${i}`])).rows[0].id as string;
  const scheduled = async (accountId: string) => {
    await op('budget_repeat_rules_create', { budget_id: budgetId, account_id: accountId, payee: 'Rent', category_id: null, memo: null, outflow: 500, inflow: 0, frequency: 'monthly', next_due_date: LATER });
    // The horizon is three months: bring the first occurrence in by hand, as the generator writes it.
    const id = newId();
    await pool.query(
      `insert into transactions (id, budget_id, account_id, date, amount, payee_id, cleared, approved, repeat, repeat_rule_id, occurrence_date, upcoming)
       select $1, budget_id, account_id, next_due_date, amount, payee_id, 'uncleared', true, 'monthly', id, next_due_date, true from txn_repeat_rules where budget_id = $2`,
      [id, budgetId],
    );
    return id;
  };

  describe('one row, two writers', () => {
    for (const [what, patch] of [['memo', { memo: 'mine' }], ['amount', { outflow: 5000, inflow: 0 }]] as const) {
      it(`a person edits the ${what} of a row whose amount the bank is changing`, async () => {
        const a = await bank(names(120));
        await a.sync();
        const id = await rowOf(a.id, 0);
        for (const t of a.sent.get(a.id)!) t.amount -= 100;
        let person!: Answer;
        expect(await a.sync(60, () => void (person = edit(id, patch)))).toMatchObject({ updated: 120, failed: 0 });
        expect((await person).status).toBe(204);
        expect(await drift()).toEqual([]);
      }, 30_000);
    }

    it('two people edit the amount of one row', async () => {
      const id = (await add(await account())).json.id;
      for (let i = 0; i < 15; i++) {
        const done = await Promise.all([edit(id, { outflow: 1000 + i, inflow: 0 }), edit(id, { outflow: 2000 + i * 3, inflow: 0 })]);
        expect(done.map((r) => r.status)).toEqual([204, 204]);
        expect(await drift()).toEqual([]);
      }
    }, 30_000);

    it('two people edit the two sides of one transfer', async () => {
      const [from, to] = [await account(), await account()];
      const id = (await add(from, { payee: '', payee_id: await transferPayee(to) })).json.id;
      const other = (await pool.query('select transfer_transaction_id as id from transactions where id = $1', [id])).rows[0].id;
      for (let i = 0; i < 15; i++) {
        const done = await Promise.all([edit(id, { outflow: 1000 + i, inflow: 0 }), edit(other, { outflow: 0, inflow: 2000 + i * 3 })]);
        expect(done.map((r) => r.status)).toEqual([204, 204]);
        expect(await drift()).toEqual([]);
        expect((await pool.query('select sum(amount)::int as n from transactions where id = any($1)', [[id, other]])).rows[0].n).toBe(0);
      }
    }, 30_000);

    it('a scheduled row becomes due while a person edits it', async () => {
      const id = await scheduled(await account());
      await pool.query('update transactions set date = current_date - 1 where id = $1', [id]);
      await Promise.all([op('budget_repeat_rules_generate', { budget_id: budgetId }), edit(id, { memo: 'mine' })]);
      expect(await drift()).toEqual([]);
    }, 30_000);

    it('a person changes a row between the read and the write of the sync', async () => {
      const a = await bank(names(3));
      await a.sync();
      const id = await rowOf(a.id, 1);
      a.sent.get(a.id)![1]!.amount -= 100;
      let person!: Answer;
      const act = async () => void ((person = edit(id, { cleared: 'uncleared', outflow: 7000, inflow: 0 })), await Promise.race([person, Bun.sleep(400)]));
      hook = { text: /UPDATE connection_transactions SET raw_received_at/, value: id, when: 'after', act };
      expect(await a.sync()).toMatchObject({ failed: 0 });
      expect((await person).status).toBe(204);
      expect(await drift()).toEqual([]);
    }, 30_000);

    it('a person deletes or moves a row the bank no longer sends', async () => {
      const a = await bank(names(6));
      const other = await account();
      await a.sync();
      for (const act of [(id: string) => op('budget_transactions_delete', { budget_id: budgetId, id }), (id: string) => edit(id, { account_id: other })]) {
        const gone = a.sent.get(a.id)!.pop()!;
        const id = (await pool.query('select id from transactions where import_id = $1', [`pluggy:${gone.externalId}`])).rows[0].id;
        expect(await a.sync()).toMatchObject({ failed: 0, deleted: 0 });
        await aDayLater(budgetId);
        let person!: Answer;
        hook = { text: /SET deleted = true/, value: id, when: 'before', act: async () => void ((person = act(id)), await Promise.race([person, Bun.sleep(400)])) };
        expect(await a.sync()).toMatchObject({ failed: 0 });
        expect((await person).status).toBe(204);
        expect(await drift()).toEqual([]);
      }
    }, 30_000);
  });

  describe('reconcile', () => {
    for (const reconcile_all of [false, true]) {
      it(`${reconcile_all ? 'everything' : 'to a stated balance'} while a sync changes and adds rows`, async () => {
        const a = await bank(names(150));
        await a.sync();
        await add(a.id);
        const list = a.sent.get(a.id)!;
        for (const t of list) t.amount -= 100;
        for (let i = 150; i < 200; i++) list.push({ ...list[0]!, externalId: `${a.id}-${i}`, description: `Late ${i}`, cleared: i % 2 === 0, raw: { id: `${a.id}-${i}` } });
        let person!: Answer;
        const reconcile = () => void (person = op('budget_accounts_reconcile', { id: a.id, budget_id: budgetId, stated_balance: -50_000, ...(reconcile_all ? { reconcile_all } : {}) }));
        expect(await a.sync(80, reconcile)).toMatchObject({ failed: 0 });
        expect((await person).status).toBeLessThan(300);
        expect(await drift()).toEqual([]);
        if (!reconcile_all) {
          const { rows } = await pool.query('select (cleared_balance + uncleared_balance)::int as n from accounts where id = $1', [a.id]);
          expect(rows[0].n).toBe(-50_000);
        }
      }, 30_000);
    }

    it('keeps a working balance typed by hand when everything is reconciled', async () => {
      const id = await account();
      await add(id);
      await op('budget_accounts_update', { id, budget_id: budgetId, working_balance: 9000 });
      await op('budget_accounts_reconcile', { id, budget_id: budgetId, stated_balance: 9000, reconcile_all: true });
      expect((await pool.query('select cleared_balance::int as c, uncleared_balance::int as u from accounts where id = $1', [id])).rows[0]).toEqual({ c: 9000, u: 0 });
    });
  });

  describe('scheduled rows', () => {
    it('are left out of a reconcile, so a later edit moves the right balance', async () => {
      const id = await account();
      await add(id);
      const row = await scheduled(id);
      await op('budget_accounts_reconcile', { id, budget_id: budgetId, stated_balance: 0, reconcile_all: true });
      expect((await pool.query('select cleared from transactions where id = $1', [row])).rows[0].cleared).toBe('uncleared');
      expect((await edit(row, { memo: 'x' })).status).toBe(204);
      expect(await drift()).toEqual([]);
    });

    it('that an earlier reconcile did mark move the cleared balance when edited, or when they become due', async () => {
      const id = await account();
      for (const act of [(row: string) => edit(row, { memo: 'x' }), () => op('budget_repeat_rules_generate', { budget_id: budgetId })]) {
        const row = await scheduled(id);
        await pool.query("update transactions set cleared = 'reconciled', date = current_date - 1 where id = $1", [row]);
        expect((await act(row)).status).toBeLessThan(300);
        expect(await drift()).toEqual([]);
        await pool.query('delete from txn_repeat_rules where budget_id = $1', [budgetId]);
      }
    });

    it('a cleared transaction made repeating for a later date gives its amount back to the cleared balance', async () => {
      const id = await account();
      const row = (await add(id, { cleared: 'cleared', date: LATER })).json.id;
      const res = await op('budget_repeat_rules_create', { budget_id: budgetId, account_id: id, payee: '', category_id: null, memo: null, outflow: 0, inflow: 0, frequency: 'monthly', attach_transaction_id: row });
      expect(res.status).toBeLessThan(300);
      expect(await drift()).toEqual([]);
    });

    for (const [what, act] of [
      ['deleted', (mirror: string) => op('budget_transactions_delete', { budget_id: budgetId, id: mirror })],
      ['given a plain payee', (mirror: string) => edit(mirror, { payee: 'Plain' })],
      ['given another amount', (mirror: string) => edit(mirror, { outflow: 0, inflow: 900 })],
    ] as const) {
      it(`linked to an account, when the other side is ${what}`, async () => {
        const [from, to] = [await account(), await account()];
        const row = await scheduled(from);
        expect((await op('budget_transfers_link', { budget_id: budgetId, links: [{ transaction_id: row, account_id: to }] })).status).toBe(200);
        expect(await drift()).toEqual([]);
        const mirror = (await pool.query('select transfer_transaction_id as id from transactions where id = $1', [row])).rows[0].id;
        expect((await act(mirror)).status).toBe(204);
        expect(await drift()).toEqual([]);
      });
    }
  });

  describe('no deadlock', () => {
    it('a person gives a row a payee the sync also writes, as the bank changes that row', async () => {
      const a = await bank(names(30));
      await a.sync();
      const id = await rowOf(a.id, 5);
      for (const t of a.sent.get(a.id)!) t.amount -= 100;
      a.sent.get(a.id)![0]!.description = 'Brand new';
      a.sent.get(a.id)![5]!.description = 'Brand new too';
      let person!: Answer;
      // The person holds the row and waits for 'Brand new'; the sync holds that payee and then wants the row.
      hook = { text: /SELECT 1 FROM public\.transactions WHERE id = \$1 FOR NO KEY UPDATE/, value: id, when: 'before', act: async () => void ((person = edit(id, { payee: 'Brand new' })), await Bun.sleep(150)) };
      expect(await a.sync()).toMatchObject({ failed: 0 });
      expect((await person).status).toBe(204);
      expect(await drift()).toEqual([]);
    }, 30_000);

    // The 600 ms one can fail on a busy machine, with 40P01 in the sync. That is no fault of the test: it is budget-xfsk. Do
    // not raise a limit or shorten the pause to make it pass. The person holds the higher account from the first statement on
    // and gives up 300 ms after asking for the lower one, but the server looks for a deadlock 1 s after the sync began to wait
    // for the higher one. When 600 ms and what the machine adds reach about 700 ms, that is first and the sync is cancelled.
    for (const pause of [0, 600]) {
      it(`an account's first transfer at the end of a sync (${pause} ms between the person's two accounts)`, async () => {
        const a = await bank(names(20), names(20, 'Store'));
        const [low, high] = [...a.ids].sort((x, y) => (x < y ? -1 : 1)) as [string, string];
        const payee = await transferPayee(low);
        // As in an account made before accounts had their transfer payee.
        await pool.query('update accounts set transfer_payee_id = null where id = $1', [high]);
        await pool.query('update payees set transfer_account_id = null where transfer_account_id = $1', [high]);
        let person!: Answer;
        const holds = Promise.withResolvers<void>();
        hook = {
          text: /UPDATE accounts SET cleared_balance = \$1/,
          value: low,
          when: 'after',
          act: async () => {
            hook = { text: /UPDATE accounts SET transfer_payee_id/i, value: high, when: 'after', act: async () => { holds.resolve(); await Bun.sleep(pause); } };
            person = add(high, { payee: '', payee_id: payee });
            await Promise.race([holds.promise, Bun.sleep(2000)]);
          },
        };
        expect(await a.sync()).toMatchObject({ added: 40, failed: 0 });
        expect((await person).status).toBe(201);
        expect(await drift()).toEqual([]);
      }, 30_000);
    }

    it('a closed account is deleted while a sync changes its rows', async () => {
      const a = await bank(names(30));
      await a.sync();
      for (const t of a.sent.get(a.id)!) t.amount -= 100;
      let person!: Answer;
      // Closed only then: a sync does not begin with a closed account. It starts with half of the rows changed: the delete has the account and waits for them. The sync goes on only after the
      // server has looked for a deadlock on the delete's side (1 s): had the delete kept the account, the sync would be cancelled.
      hook = {
        text: /SELECT 1 FROM public\.transactions WHERE id = \$1 FOR NO KEY UPDATE/,
        value: await rowOf(a.id, 15),
        when: 'before',
        act: async () => {
          expect((await op('budget_accounts_update', { id: a.id, budget_id: budgetId, closed: true })).status).toBe(200);
          await blockedOrDone((person = op('budget_accounts_delete', { id: a.id, budget_id: budgetId })));
          await Bun.sleep(1200);
        },
      };
      expect(await a.sync()).toMatchObject({ updated: 30, failed: 0 });
      expect((await person).status).toBe(204);
      expect((await pool.query('select count(*)::int as n from transactions where account_id = $1 and not deleted', [a.id])).rows[0].n).toBe(0);
      expect(await drift()).toEqual([]);
    }, 30_000);
  });

  describe('the matcher links a pair at the end of a sync', () => {
    const sending = async () => {
      const [from, a] = [await bank([]), await bank([])];
      const [out, inn] = [from.id, a.id];
      const side = (id: string, description: string, amount: number) =>
        (id === out ? from : a).sent.get(id)!.push({ externalId: `${id}-0`, externalAccountId: `up-${id}`, description, amount, cleared: true, date: today, currencyCode: null, raw: { id: `${id}-0` } });
      const payee = `To savings ${++accounts}`;
      side(out, payee, -5000);
      await from.sync();
      // The person's standing answer for the payee: a transfer to the other account.
      await pool.query("update payees set transfer_rule = 'account', transfer_rule_account_id = $2 where budget_id = $1 and name = $3", [budgetId, inn, payee]);
      side(inn, 'Arrived', 5000);
      return { a, id: await rowOf(out, 0) };
    };
    const linked = async (id: string) => (await pool.query('select transfer_transaction_id as other from transactions where id = $1', [id])).rows[0].other !== null;

    it('when nobody touches it', async () => {
      const { a, id } = await sending();
      expect(await a.sync()).toMatchObject({ added: 1, failed: 0 });
      expect(await linked(id)).toBe(true);
      expect(await unequal()).toEqual([]);
    }, 30_000);

    it('but not when a person changed one side since it was read', async () => {
      const category = newId();
      await pool.query("with g as (insert into category_groups (budget_id, name) values ($1, 'G') returning id) insert into categories (id, budget_id, group_id, name) select $2, $1, id, 'Food' from g", [budgetId, category]);
      for (const patch of [{ outflow: 7000, inflow: 0 }, { category_id: category }]) {
        await pool.query('update transactions set deleted = true where budget_id = $1', [budgetId]);
        await pool.query('update accounts set cleared_balance = 0, uncleared_balance = 0 where budget_id = $1', [budgetId]);
        const { a, id } = await sending();
        hook = { text: /^\s*WITH dismissed AS MATERIALIZED/, when: 'after', act: async () => void expect((await edit(id, patch)).status).toBe(204) };
        expect(await a.sync()).toMatchObject({ added: 1, failed: 0 });
        expect(hook).toBeNull();
        expect(await linked(id)).toBe(false);
        expect(await unequal()).toEqual([]);
        expect((await pool.query('select category_id from transactions where id = $1', [id])).rows[0].category_id).toBe(patch.category_id ?? null);
        expect(await drift()).toEqual([]);
      }
    }, 30_000);
  });

  it('deleting a connection waits for its running sync before it unlinks the accounts the caller lost', async () => {
    const a = await bank(names(30));
    // The budget now belongs to someone else, so the delete drops the link by itself.
    const other = newId();
    await pool.query("insert into users (id, email, role) values ($1, $2, 'user')", [other, 'other@balances.test']);
    await pool.query('update budgets set owner_user_id = $1 where id = $2', [other, budgetId]);
    const link = async () => (await pool.query('select connection_id from accounts where id = $1', [a.id])).rows[0].connection_id;
    let person!: Answer;
    let atTheEnd: unknown;
    // The delete waits for 5 s at most, so it starts at the last row. Not later: then the sync has the account itself locked, and
    // the delete would wait for that also without the budget's import lock.
    hook = {
      text: /FROM public\.connection_transactions\s+WHERE budget_id = \$1 AND provider = \$2 AND external_transaction_id = \$3/,
      value: `${a.id}-29`,
      when: 'before',
      act: async () => {
        hook = { text: /UPDATE public\.connections SET last_synced_at/, when: 'before', act: async () => void (atTheEnd = await link()) };
        await blockedOrDone((person = op('connections_delete', { id: a.connectionId })));
      },
    };
    expect(await a.sync()).toMatchObject({ added: 30, failed: 0 });
    expect(atTheEnd).toBe(a.connectionId);
    // No provider keys in a test, so what follows the unlink is refused.
    expect((await person).status).toBe(503);
    expect(await link()).toBeNull();
    await pool.query('delete from budgets where id = $1', [budgetId]);
    await pool.query('delete from users where id = $1', [other]);
  }, 30_000);

  it('the check names the account, its stored balances and what its transactions add up to, and changes nothing', async () => {
    const [right, wrong] = [await account(), await account()];
    await add(right);
    await add(wrong, { cleared: 'cleared' });
    await scheduled(wrong);
    await pool.query('update accounts set cleared_balance = cleared_balance + 70, uncleared_balance = 5 where id = $1', [wrong]);
    const found = await withTransaction(pool, async (client) => {
      await client.query('SET TRANSACTION READ ONLY');
      return findBalanceDrift(client, budgetId);
    });
    expect(found).toEqual([expect.objectContaining({ account_id: wrong, budget_id: budgetId, cleared: -930, uncleared: 5, ledger_cleared: -1000, ledger_uncleared: 0 })]);
    expect(await drift()).toEqual(found);
  });

  it('the command prints the accounts that differ, and the transfers whose sides do', async () => {
    const [wrong, from, to] = [await account(), await account(), await account()];
    const side = (await add(from, { payee: '', payee_id: await transferPayee(to) })).json.id;
    await pool.query('update transactions set amount = -1500 where id = $1', [side]);
    expect(await unequal()).toEqual([expect.objectContaining({ budget_id: budgetId })]);
    await add(wrong);
    await pool.query('update accounts set uncleared_balance = 5 where id = $1', [wrong]);
    const run = Bun.spawn(['bun', 'src/balances.ts', 'check'], { cwd: `${import.meta.dir}/..`, env: { ...process.env, DATABASE_URL: pool.options.connectionString! }, stdout: 'pipe', stderr: 'pipe' });
    const printed = await new Response(run.stdout).text();
    expect(await run.exited).toBe(0);
    expect(printed.split('\n').find((line) => line.includes(wrong))?.split('\t').slice(3)).toEqual(['0', '5', '0', '-1000', '1005']);
    expect(printed).toMatch(new RegExp(`transfer .*${side}.*: (-1500 and 1000|1000 and -1500)`));
  }, 20_000);

  it('a random mix of edits, transfers, reconciles, schedules and syncs at once', async () => {
    let seed = 7;
    const random = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296;
    const pick = <T>(list: readonly T[]) => list[Math.floor(random() * list.length)]!;
    const a = await bank(names(25), names(25, 'Store'));
    const all = [...a.ids, await account(), await account()];
    await a.sync();
    for (const id of all) await add(id);
    const row = async (where = '') => (await pool.query(`select id, account_id from transactions where budget_id = $1 and not deleted ${where} order by random() limit 1`, [budgetId])).rows[0];
    const amount = () => (random() < 0.5 ? { outflow: 1 + Math.floor(random() * 5000), inflow: 0 } : { outflow: 0, inflow: 1 + Math.floor(random() * 5000) });
    let next = 1000;
    const acts: (() => Promise<{ status: number } | undefined>)[] = [
      () => add(pick(all), { payee: pick(['By hand', 'Shop 3', `New ${next++}`]), cleared: pick(['cleared', 'uncleared']), ...amount() }),
      async () => { const [x, y] = random() < 0.5 ? [all[0]!, all[2]!] : [all[3]!, all[1]!]; return add(x, { payee: '', payee_id: await transferPayee(y), ...amount() }); },
      async () => edit((await row()).id, { ...amount(), cleared: pick(['cleared', 'uncleared']) }),
      async () => edit((await row()).id, { memo: `m${next++}` }),
      async () => edit((await row()).id, { account_id: pick(all) }),
      async () => edit((await row()).id, { payee: pick(['Shop 1', `New ${next++}`]) }),
      async () => op('budget_transactions_delete', { budget_id: budgetId, id: (await row()).id }),
      () => op('budget_accounts_reconcile', { id: pick(all), budget_id: budgetId, stated_balance: Math.floor(random() * 9999) - 5000, ...(random() < 0.5 ? { reconcile_all: true } : {}) }),
      async () => { const t = await row('and transfer_transaction_id is null'); return op('budget_transfers_link', { budget_id: budgetId, links: [{ transaction_id: t.id, account_id: pick(all.filter((x) => x !== t.account_id)) }] }); },
      () => op('budget_repeat_rules_create', { budget_id: budgetId, account_id: pick(all), payee: 'Rent', category_id: null, memo: null, outflow: 500, inflow: 0, frequency: 'weekly', next_due_date: today }),
      async () => { const t = await row('and upcoming'); return t && edit(t.id, amount()); },
    ];
    for (let round = 0; round < 25; round++) {
      const list = a.sent.get(pick(a.ids))!;
      for (let i = 0; i < 4; i++) {
        pick(list).amount -= 7 + i;
        list.push({ ...list[0]!, externalId: `${list[0]!.externalAccountId}-${next}`, description: `New ${next}`, amount: -next, cleared: random() < 0.7, raw: { id: `${next++}` } });
      }
      list.splice(Math.floor(random() * list.length), 1);
      const [synced, ...answers] = await Promise.all([a.sync(), ...Array.from({ length: 6 }, () => pick(acts)())]);
      expect(synced.failed).toBe(0);
      expect(answers.filter((r) => r && r.status >= 500)).toEqual([]);
      expect(await drift()).toEqual([]);
      expect(await unequal()).toEqual([]);
    }
  }, 120_000);
});
