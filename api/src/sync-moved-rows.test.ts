/**
 * A bank row belongs to the bank account it came from, wherever the person moved it (budget-qwqa): only a sync of that bank account
 * may decide that the bank withdrew it, and then it goes from the account it is in now.
 */
import type { AccountIdentity } from '@shared/domain/bank-identity';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { Hono } from 'hono';

import { contracts } from '@shared/contracts/budget';
import { newId } from '@shared/id';
import { listBankRecords } from './budget/store/bank-fields';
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
  c.set('user', { id: b.userId, email: 'moved@syscd.local', googleSub: null, role: 'user', status: 'active' } satisfies IdentityUser);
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

describe.skipIf(!dbReady)('bank rows moved between accounts (budget-qwqa)', () => {
  let one: string;
  let two: string;
  let cash: string;
  /** The connection the sync runs on, and the rows of each bank account. */
  let connectionId: string;
  let upstream: Record<string, AggregatedTransaction[]>;
  /** Per bank account, from which day on each pull asked; null: everything the sync window has. */
  let asked: Record<string, (string | null)[]>;
  /** What the account objects say of who holds them. */
  let holders: Record<string, AccountIdentity>;

  const up = (account: string, id: string, amount: number, date = day(2), description = `Bank ${id}`): AggregatedTransaction => ({
    externalId: id,
    externalAccountId: account,
    description,
    amount,
    cleared: true,
    date,
    currencyCode: null,
    raw: { id, accountId: account, description, date: `${date}T12:00:00.000Z`, amount: amount / 1000 },
  });
  /** A card instalment as Pluggy sends it; `purchase`: how many days ago it was bought. */
  const instalment = (account: string, id: string, status: 'POSTED' | 'PENDING', date: string, purchase = 40, description = 'Shoes 02/03'): AggregatedTransaction => {
    const row = up(account, id, -50_000, date, description);
    return { ...row, cleared: status === 'POSTED', raw: { ...row.raw, status, creditCardMetadata: { installmentNumber: 2, totalInstallments: 3, purchaseDate: `${day(purchase)}T00:00:00.000Z` } } };
  };
  const connect = async () =>
    (await connections.upsertConnection({ userId: b.userId, provider: 'pluggy', externalId: `item-${newId()}`, clientUserId: b.userId, status: 'connected', environment: 'production' })).id;
  const linkTo = (accountId: string, externalId: string | null, connection = connectionId) =>
    pool.query("update accounts set connection_id = $2, external_account_id = $3, currency = 'BRL' where id = $1", [accountId, externalId && connection, externalId]);
  const syncOf = async (id: string, ignoreWatermark = false) => {
    const result = await syncConnectionTransactions({
      userId: b.userId,
      connectionId: id,
      ignoreWatermark,
      aggregator: {
        environment: 'production',
        listExternalAccounts: async () => [],
        listAccountIdentities: async () => Object.entries(holders).map(([externalId, identity]) => ({ externalId, identity })),
        listTransactions: async (account: string, window: { from?: string } = {}) => {
          (asked[account] ??= []).push(window.from ?? null);
          return { transactions: structuredClone(upstream[account] ?? []), hasMore: false };
        },
      } as unknown as BankAggregator,
    });
    expect(result.failed).toBe(0);
    expect(await findBalanceDrift(pool, b.budgetId)).toEqual([]);
    return result;
  };
  const sync = (ignoreWatermark = false) => syncOf(connectionId, ignoreWatermark);
  /** The live rows as `bank id: amount` per account. */
  const live = async () => {
    const { rows } = await pool.query<{ account_id: string; id: string }>(
      `select t.account_id, coalesce(split_part(t.import_id, ':', 2), 'by hand') || ' ' || t.amount as id from transactions t where t.budget_id = $1 and not t.deleted order by 2`,
      [b.budgetId],
    );
    const of = (account: string) => rows.filter((r) => r.account_id === account).map((r) => r.id);
    return { one: of(one), two: of(two), cash: of(cash) };
  };
  const idOf = async (bankId: string) => (await pool.query('select id from transactions where budget_id = $1 and import_id = $2', [b.budgetId, `pluggy:${bankId}`])).rows[0].id as string;
  const move = async (bankId: string, account: string) => ok('budget_transactions_update', { id: await idOf(bankId), patch: { account_id: account } });
  const withdraw = (account: string, bankId: string) => (upstream[account] = upstream[account]!.filter((t) => t.externalId !== bankId));

  beforeEach(async () => {
    b = await newBudget('moved');
    one = b.accountId;
    two = await newAccount(b.budgetId, 'Two');
    cash = await newAccount(b.budgetId, 'Cash');
    connectionId = await connect();
    asked = {};
    holders = {};
    await linkTo(one, 'B1');
    await linkTo(two, 'B2');
    upstream = { B1: [up('B1', 'a', -20_000), up('B1', 'b', -1000)], B2: [up('B2', 'c', -3000)] };
    await sync();
    expect(await live()).toEqual({ one: ['a -20000', 'b -1000'], two: ['c -3000'], cash: [] });
  });
  afterEach(async () => {
    // The budgets Fresh Start made.
    await pool.query('delete from budgets where owner_user_id = $1 and id <> $2', [b.userId, b.budgetId]);
    // The next test uses the same bank accounts, which must not count as linked to this budget then.
    await pool.query('update accounts set connection_id = null, external_account_id = null where budget_id = $1', [b.budgetId]);
  });
  afterAll(cleanupFixtures);

  describe('the first sync of an account (budget-yv0c)', () => {
    /** The full window and the days of a daily pull. */
    const daily = day(DAILY_SYNC_DAYS);
    const older = (from: string | null | undefined) => from === null || from! < daily;

    beforeEach(async () => {
      await pool.query('update connections set sync_window_days = 0 where id = $1', [connectionId]);
      upstream.O = [up('O', 'new', -400), up('O', 'old', -500, day(200))];
      asked = {};
    });

    it('reads the history when all it holds are rows moved into it; those stay, once, also after a second sync', async () => {
      await move('a', cash);
      await linkTo(cash, 'O');
      const a = await idOf('a');
      expect(await sync()).toMatchObject({ added: 2, deleted: 0, possible_doubles: 0 });
      const after = { one: ['b -1000'], two: ['c -3000'], cash: ['a -20000', 'new -400', 'old -500'] };
      expect(await live()).toEqual(after);
      expect(await sync()).toMatchObject({ added: 0, updated: 0, deleted: 0 });
      expect(await live()).toEqual(after);
      expect(await idOf('a')).toBe(a);
      expect(asked.O!.map(older)).toEqual([true, false]);
      // The account the row came from is not read from the start again.
      expect(asked.B1!.map(older)).toEqual([false, false]);
    });

    it('reads the last days when it has rows of its own bank account, alone or next to moved ones', async () => {
      await move('c', one);
      await sync();
      expect([...asked.B1!, ...asked.B2!].map(older)).toEqual([false, false]);
      expect(await live()).toEqual({ one: ['a -20000', 'b -1000', 'c -3000'], two: [], cash: [] });
    });

    for (const [origin, from] of [
      ['does not say where it came from', null],
      ['came from a bank account that is not linked now', 'gone'],
    ] as const)
      it(`reads the last days when a row in it ${origin}`, async () => {
        await move('a', cash);
        await linkTo(cash, 'O');
        await pool.query('update pluggy_transactions set pluggy_account_id = $2 where transaction_id = $1', [await idOf('a'), from]);
        await sync();
        expect(asked.O!.map(older)).toEqual([false]);
      });

    for (const moved of [false, true])
      it(`an account with rows of its own, ${moved ? 'most of them moved away' : 'all still in it'}, reads the last days when its bank is connected again`, async () => {
        upstream.B1!.push(up('B1', 'd', -100, day(4)), up('B1', 'e', -200, day(6)));
        await sync();
        if (moved) for (const id of ['a', 'd', 'e']) await move(id, two);
        await linkTo(one, 'N1');
        upstream.N1 = upstream.B1!.map((t) => up('N1', `n-${t.externalId}`, t.amount, t.date, t.description));
        await sync();
        await sync();
        expect(asked.N1!.map(older)).toEqual([false, false]);
      });

    it('and when it is linked to another bank account, also with a row moved in next to its own', async () => {
      await move('c', one);
      await linkTo(one, 'O');
      await sync();
      await sync();
      expect(asked.O!.map(older)).toEqual([false, false]);
    });
  });

  for (const earlier of [0, 3, 9])
    it(`a moved row the bank dates ${earlier} days earlier when it posts is never taken for withdrawn (budget-qdz2)`, async () => {
      /** What the bank has, by age in days; a pull gets what is in its period. */
      let has = [['old', 4], ['stays', 4], ['fresh', 0]] as [string, number][];
      const send = (all = false) => (upstream.B1 = has.filter(([, ago]) => all || ago <= DAILY_SYNC_DAYS).map(([id, ago]) => up('B1', id, -700, day(ago))));
      const rows = async () => (await live()).two.includes('old -700') && (await live()).one.includes('stays -700');
      upstream.B2 = [];
      await pool.query('delete from transactions where budget_id = $1', [b.budgetId]);
      await pool.query('update accounts set cleared_balance = 0, uncleared_balance = 0 where budget_id = $1', [b.budgetId]);
      send();
      await sync();
      await move('old', two);
      has = has.map(([id, ago]) => [id, id === 'fresh' ? ago : ago + earlier]);
      for (let n = 0; n < 40; n += 1) {
        send();
        expect(await sync(), `day ${n}`).toMatchObject({ deleted: 0 });
        await pool.query('update transactions set date = date - 1 where budget_id = $1', [b.budgetId]);
        await pool.query('update connection_transactions set synced_date = synced_date - 1 where budget_id = $1', [b.budgetId]);
        has = [...has.map(([id, ago]): [string, number] => [id, ago + 1]), [`d${n}`, 0]];
      }
      expect(await rows()).toBe(true);
      // A re-import reads the whole history (and today's new row): nothing goes while the bank has the row, and it goes when the bank does not.
      send(true);
      expect(await sync(true)).toMatchObject({ added: 1, deleted: 0 });
      expect(await rows()).toBe(true);
      has = has.filter(([id]) => id !== 'old');
      send(true);
      expect(await sync(true)).toMatchObject({ deleted: 1 });
    }, 60_000);

  it('a moved row the bank withdraws goes at the next sync, unless it is among the first days of the period (budget-qdz2)', async () => {
    const others = upstream.B1!;
    upstream.B1 = [...others, up('B1', 'inside', -700, day(DAILY_SYNC_DAYS - 10)), up('B1', 'edge', -800, day(DAILY_SYNC_DAYS - 9))];
    await sync();
    await move('inside', two);
    await move('edge', two);
    upstream.B1 = others;
    expect(await sync()).toMatchObject({ deleted: 1 });
    expect((await live()).two).toEqual(['c -3000', 'edge -800']);
    expect(await sync(true)).toMatchObject({ deleted: 1 });
    expect((await live()).two).toEqual(['c -3000']);
  });

  for (const reimport of [false, true]) {
    describe(reimport ? 're-import history' : 'daily sync', () => {
      it('a row moved to another linked account stays there, once, and can be moved back', async () => {
        await move('a', two);
        for (let n = 0; n < 2; n++) {
          expect(await sync(reimport)).toMatchObject({ deleted: 0, added: 0, skipped_other_account: 1 });
          expect(await live()).toEqual({ one: ['b -1000'], two: ['a -20000', 'c -3000'], cash: [] });
        }
        await move('a', one);
        expect(await sync(reimport)).toMatchObject({ deleted: 0, added: 0 });
        expect(await live()).toEqual({ one: ['a -20000', 'b -1000'], two: ['c -3000'], cash: [] });
      });

      it('also when its own bank account is of another connection, whichever syncs first', async () => {
        const other = await connect();
        await linkTo(two, 'B2', other);
        await move('a', two);
        for (const id of [other, connectionId, other]) expect(await syncOf(id, reimport)).toMatchObject({ deleted: 0, added: 0 });
        expect((await live()).two).toEqual(['a -20000', 'c -3000']);
      });

      for (const to of ['a linked', 'an unlinked'] as const)
        it(`a row the bank withdrew goes from ${to} account it was moved to, and does not come back`, async () => {
          const target = to === 'a linked' ? two : cash;
          await move('a', target);
          withdraw('B1', 'a');
          expect(await sync(reimport)).toMatchObject({ deleted: 1 });
          expect(await live()).toEqual({ one: ['b -1000'], two: ['c -3000'], cash: [] });
          upstream.B1!.push(up('B1', 'a', -20_000));
          expect(await sync(reimport)).toMatchObject({ deleted: 0, added: 0, skipped_deleted: 1 });
        });

      it('the bank withdrawing a row leaves a moved one the person edited or reconciled', async () => {
        await move('a', two);
        await ok('budget_transactions_update', { id: await idOf('a'), patch: { memo: 'mine' } });
        await move('b', cash);
        await ok('budget_transactions_update', { id: await idOf('b'), patch: { cleared: 'reconciled' } });
        upstream.B1 = [];
        expect(await sync(reimport)).toMatchObject({ deleted: 0 });
        expect(await live()).toEqual({ one: [], two: ['a -20000', 'c -3000'], cash: ['b -1000'] });
      });

      it('an account linked to another bank account keeps the rows it has', async () => {
        await linkTo(two, null);
        await linkTo(one, 'B3');
        upstream.B3 = [up('B3', 'z', -9000)];
        expect(await sync(reimport)).toMatchObject({ deleted: 0, added: 1 });
        expect((await live()).one).toEqual(['a -20000', 'b -1000', 'z -9000']);
      });

      it('unlinked and linked again to the same bank account, nothing changes', async () => {
        await move('a', two);
        await linkTo(one, null);
        expect(await sync(reimport)).toMatchObject({ deleted: 0, added: 0 });
        await linkTo(one, 'B1');
        expect(await sync(reimport)).toMatchObject({ deleted: 0, added: 0 });
        expect(await live()).toEqual({ one: ['b -1000'], two: ['a -20000', 'c -3000'], cash: [] });
      });

      describe('the same bank account connected again, with new ids (budget-8c23)', () => {
        /** Every row of B1 as the new connection sends it, with its text or another one. */
        const reconnect = async (texts: Record<string, string> = {}) => {
          await linkTo(one, 'N1');
          upstream.N1 = upstream.B1!.map((t) => up('N1', `n-${t.externalId}`, t.amount, t.date, texts[t.externalId] ?? t.description));
        };
        const facts = async (id: string) =>
          (await pool.query('select account_id, amount::int, memo, category_id, payee_id, deleted, transfer_transaction_id, import_id from transactions where id = $1', [id])).rows[0];
        beforeEach(async () => {
          upstream.B1!.push(...['d', 'e', 'f'].map((id, n) => up('B1', id, -100 * (n + 1), day(3 + n))));
          await sync();
        });

        it('every row counts once and stays as the person left it: moved, edited, or with another text from the bank', async () => {
          const ids = Object.fromEntries(await Promise.all(['a', 'b', 'd', 'e', 'f'].map(async (id) => [id, await idOf(id)] as const)));
          await move('a', two);
          await move('b', cash);
          await ok('budget_transactions_update', { id: ids.d, patch: { memo: 'mine', outflow: 150, inflow: 0 } });
          await sync();
          await ok('budget_transactions_update', { id: ids.e, patch: { date: day(9) } });
          const before = await Promise.all(Object.values(ids).map(facts));
          await reconnect({ f: 'Reworded', b: 'Also reworded' });
          for (let n = 0; n < 2; n++) {
            expect(await sync(reimport)).toMatchObject({ added: 0, deleted: 0, possible_doubles: 0 });
            expect(await live()).toEqual({ one: ['n-d -150', 'n-e -200', 'n-f -300'], two: ['c -3000', 'n-a -20000'], cash: ['n-b -1000'] });
            expect(await Promise.all(Object.values(ids).map(facts))).toEqual(before.map((row) => ({ ...row, import_id: row.import_id.replace(':', ':n-') })));
          }
          // The former bank account is a note for the sync: the app does not get it.
          const records = await listBankRecords(pool, b.budgetId, Object.values(ids));
          expect(records.size).toBe(5);
          for (const { bank } of records.values()) expect(bank).not.toHaveProperty('pluggy_former_account_id');
          // From here on they are rows of the new bank account.
          withdraw('N1', 'n-a');
          expect(await sync(reimport)).toMatchObject({ deleted: 1 });
          expect((await live()).two).toEqual(['c -3000']);
        });

        it('a row the person deleted stays deleted, and its new copy does not come in', async () => {
          await ok('budget_transactions_delete', { id: await idOf('a') });
          await ok('budget_transactions_delete', { id: await idOf('f') });
          await reconnect({ f: 'Reworded' });
          expect(await sync(reimport)).toMatchObject({ added: 0, deleted: 0, skipped_deleted: 2 });
          expect((await live()).one).toEqual(['n-b -1000', 'n-d -100', 'n-e -200']);
        });

        it('a transfer, a category and "not a transfer" stay with the row', async () => {
          upstream.B2!.push(up('B2', 'in', 20_000));
          await sync();
          const [a, b1, into] = [await idOf('a'), await idOf('b'), await idOf('in')];
          if ((await facts(a)).transfer_transaction_id === null) await ok('budget_transfers_link', { links: [{ transaction_id: a, counterpart_id: into }] });
          await pool.query("insert into transfer_marks (budget_id, transaction_id, state) values ($1, $2, 'dismissed')", [b.budgetId, b1]);
          await ok('budget_transactions_update', { id: await idOf('d'), patch: { category_id: b.food } });
          await reconnect();
          expect(await sync(reimport)).toMatchObject({ added: 0, deleted: 0 });
          expect(await facts(a)).toMatchObject({ transfer_transaction_id: into, import_id: 'pluggy:n-a' });
          expect(await facts(into)).toMatchObject({ transfer_transaction_id: a });
          expect(await facts(await idOf('n-d'))).toMatchObject({ category_id: b.food });
          expect((await pool.query('select transaction_id from transfer_marks where budget_id = $1', [b.budgetId])).rows).toContainEqual({ transaction_id: b1 });
        });

        it('two real payments of one day and amount stay two; which is which is not guessed', async () => {
          upstream.B1!.push(up('B1', 'x1', -700, day(3), 'Coffee'), up('B1', 'x2', -700, day(3), 'Coffee'), up('B1', 'y1', -900, day(4), 'Bus'), up('B1', 'y2', -900, day(4), 'Metro'));
          await sync();
          await reconnect({ y1: 'Ticket 1', y2: 'Ticket 2' });
          upstream.N1!.push(up('N1', 'x3', -700, day(3), 'Coffee'));
          expect(await sync(reimport)).toMatchObject({ added: 3, deleted: 0, possible_doubles: 2 });
          const rows = (await live()).one;
          expect(rows.filter((r) => r.endsWith(' -700'))).toEqual(['n-x1 -700', 'n-x2 -700', 'x3 -700']);
          // A double the person can see, not a payment that is gone.
          expect(rows.filter((r) => r.endsWith(' -900'))).toEqual(['n-y1 -900', 'n-y2 -900', 'y1 -900', 'y2 -900']);
          expect(await sync(reimport)).toMatchObject({ added: 0, deleted: 0, possible_doubles: 0 });
        });

        it('another bank account linked to the same account takes over nothing, also not an equal payment', async () => {
          await linkTo(one, 'B3');
          upstream.B3 = [up('B3', 'z1', -1000, day(2), 'Bank b'), up('B3', 'z2', -300, day(5), 'Other'), ...[6, 7, 8, 9].map((n) => up('B3', `z${n}`, -10_000 - n, day(n - 4)))];
          expect(await sync(reimport)).toMatchObject({ added: 6, deleted: 0, possible_doubles: 2 });
        });

        it('with most old rows moved away nothing is taken over, and the job log counts the doubles', async () => {
          for (const id of ['a', 'b', 'd', 'e']) await move(id, cash);
          await reconnect();
          expect(await sync(reimport)).toMatchObject({ added: 5, deleted: 0, possible_doubles: 5 });
          expect((await live()).cash).toHaveLength(4);
          expect(await sync(reimport)).toMatchObject({ added: 0, deleted: 0, possible_doubles: 0 });
        });

        it('an unlinked account of another bank with one equal payment causes no warning', async () => {
          upstream.B2!.push(up('B2', 'c2', -41), up('B2', 'c3', -42));
          await sync();
          await linkTo(two, null);
          upstream.B1!.push(up('B1', 'new', -3000, day(2), 'Bank c'), up('B1', 'more', -31), up('B1', 'more2', -32));
          expect(await sync(reimport)).toMatchObject({ added: 3, deleted: 0, possible_doubles: 0 });
        });

        it('another real account linked to the same account keeps its own fee, though that is all the old one had', async () => {
          upstream.B1 = [1, 2, 3, 4].map((n) => up('B1', `fee${n}`, -32_000, day(n), 'Fee'));
          await sync(true);
          const before = (await live()).one;
          await linkTo(one, 'B3');
          upstream.B3 = [...[1, 2, 3, 4].map((n) => up('B3', `z${n}`, -32_000, day(n), 'Fee')), ...[5, 6, 7].map((n) => up('B3', `z${n}`, -n, day(n - 4)))];
          expect(await sync(reimport)).toMatchObject({ added: 7, deleted: 0, possible_doubles: 4 });
          expect((await live()).one).toEqual(expect.arrayContaining(before));
        });

        it('another budget that is still linked to the old connection changes nothing', async () => {
          const other = await newBudget('moved-other');
          await linkTo(other.accountId, 'B1', await connect());
          await move('a', two);
          await reconnect();
          expect(await sync(reimport)).toMatchObject({ added: 0, deleted: 0, possible_doubles: 0 });
          expect(await live()).toEqual({ one: ['n-b -1000', 'n-d -100', 'n-e -200', 'n-f -300'], two: ['c -3000', 'n-a -20000'], cash: [] });
          await linkTo(other.accountId, null);
        });

        it('moved rows the first pull did not have take over their ids later', async () => {
          await move('a', two);
          await reconnect();
          const all = upstream.N1!;
          withdraw('N1', 'n-a');
          expect(await sync(reimport)).toMatchObject({ added: 0, possible_doubles: 0 });
          upstream.N1 = all;
          expect(await sync(reimport)).toMatchObject({ added: 0, deleted: 0, possible_doubles: 0 });
          expect((await live()).two).toEqual(['c -3000', 'n-a -20000']);
        });

        it('one old row that only a later import of the history brings takes over its id', async () => {
          upstream.B1!.push(up('B1', 'old', -60_000, day(80)));
          await sync(true);
          await reconnect();
          const all = upstream.N1!;
          withdraw('N1', 'n-old');
          expect(await sync()).toMatchObject({ added: 0, possible_doubles: 0 });
          upstream.N1 = all;
          expect(await sync(true)).toMatchObject({ added: 0, deleted: 0, possible_doubles: 0 });
          expect((await live()).one).toHaveLength(6);
        });

        describe('whose account it is', () => {
          /** A Pix as Pluggy sends it: our side with the account number. */
          const pix = (account: string, id: string, amount: number, date: string, number: string, description = `Pix ${id}`): AggregatedTransaction => {
            const row = up(account, id, amount, date, description);
            const us = { name: 'ANA LIMA', documentNumber: { type: 'CPF', value: '111.444.777-35' }, branchNumber: '0001', routingNumber: '341', accountNumber: number };
            const them = { name: 'LOJA', documentNumber: { type: 'CNPJ', value: '11.222.333/0001-81' }, branchNumber: '0001', routingNumber: '260', accountNumber: '777777-7' };
            return { ...row, raw: { ...row.raw, paymentData: { paymentMethod: 'PIX', payer: amount < 0 ? us : them, receiver: amount < 0 ? them : us } } };
          };
          const cashRows = async () => (await live()).cash;

          it('the number in the account object tells two accounts apart when the new rows name none', async () => {
            await linkTo(cash, 'O');
            upstream.O = [1, 2, 3, 4].map((n) => pix('O', `o${n}`, -500 * n, day(n), '12345-6', 'Pix'));
            await sync(true);
            await linkTo(cash, 'M');
            upstream.M = [1, 2, 3, 4].map((n) => up('M', `m${n}`, -500 * n, day(n), 'Pix'));
            holders.M = { document: null, documentType: null, bankCode: '341', ispb: null, branch: null, accountNumber: '65432-1', holderName: null };
            expect(await sync(reimport)).toMatchObject({ added: 4, deleted: 0, possible_doubles: 4 });
          });

          for (const later of ['its own payments', 'its number'] as const)
            it(`one wrong match of the first pull does not bring the older months, once the new account shows ${later}`, async () => {
              const charges = (account: string, months: number[]) =>
                months.flatMap((m) => [[5, -32_000, 'Fee'], [12, -9900, 'Insurance'], [20, -5000, 'SMS notice']].map(([ago, amount, text]) => ({ id: `${account}${m}-${ago}`, amount: amount as number, date: day((ago as number) + 30 * m), text: text as string })));
              await linkTo(cash, 'O');
              upstream.O = charges('O', [0, 1, 2, 3, 4, 5]).map((r) => pix('O', r.id, r.amount, r.date, '12345-6', r.text));
              await sync(true);
              await linkTo(cash, 'M');
              // Nothing tells the two apart yet: these three are the loss that is accepted.
              upstream.M = charges('M', [0]).map((r) => up('M', r.id, r.amount, r.date, r.text));
              expect(await sync()).toMatchObject({ added: 0, deleted: 0 });
              upstream.M.push(...charges('M', [1, 2, 3, 4, 5]).map((r) => up('M', r.id, r.amount, r.date, r.text)));
              if (later === 'its number') upstream.M.push(pix('M', 'm-own', -777, day(40), '65432-1'));
              else upstream.M.push(...Array.from({ length: 60 }, (_, n) => up('M', `m-own${n}`, -70_000 - n, day(31 + n * 2), `Shop ${n}`)));
              const own = later === 'its number' ? 1 : 60;
              expect(await sync(true)).toMatchObject({ added: 15 + own, deleted: 0, possible_doubles: 15 });
              expect(await cashRows()).toHaveLength(18 + 15 + own);
            });

          it('a savings and a checking account under one number stay two, with a transfer between them and equal payments in both', async () => {
            await linkTo(cash, 'O');
            upstream.O = [pix('O', 'o1', -90_000, day(4), '12345-6', 'Transfer'), pix('O', 'o2', -500, day(3), '12345-6', 'Fee'), pix('O', 'o3', 10, day(2), '12345-6', 'Yield')];
            await sync(true);
            await linkTo(cash, 'M');
            upstream.M = [pix('M', 'm1', 90_000, day(4), '12345-6', 'Transfer'), pix('M', 'm2', -500, day(3), '12345-6', 'Fee'), pix('M', 'm3', 10, day(2), '12345-6', 'Yield')];
            expect(await sync(reimport)).toMatchObject({ added: 3, deleted: 0, possible_doubles: 2 });
            expect(await sync(true)).toMatchObject({ added: 0, deleted: 0 });
            expect(await cashRows()).toHaveLength(6);
          });

          for (const [digits, added] of [['1111', 0], ['2222', 4]] as const)
            it(`a card ${added ? 'with other last digits takes over nothing' : 'with the same last digits goes by its payments'}`, async () => {
              const card = (account: string, id: string, amount: number, date: string, cardNumber: string) => {
                const row = up(account, id, amount, date, 'Shop');
                return { ...row, raw: { ...row.raw, creditCardMetadata: { cardNumber } } };
              };
              await linkTo(cash, 'O');
              upstream.O = [1, 2, 3, 4].map((n) => card('O', `o${n}`, -500 * n, day(n), '1111'));
              await sync(true);
              await linkTo(cash, 'M');
              upstream.M = [1, 2, 3, 4].map((n) => card('M', `m${n}`, -500 * n, day(n), digits));
              expect(await sync(reimport)).toMatchObject({ added, deleted: 0, possible_doubles: added });
            });

          it('two accounts of one person take over nothing though every payment agrees, and the job log counts them', async () => {
            await linkTo(cash, 'O');
            upstream.O = [1, 2, 3, 4].map((n) => pix('O', `o${n}`, -500 * n, day(n), '12345-6', 'Pix'));
            await sync(true);
            await linkTo(cash, 'M');
            upstream.M = [1, 2, 3, 4].map((n) => pix('M', `m${n}`, -500 * n, day(n), '65432-1', 'Pix'));
            expect(await sync(reimport)).toMatchObject({ added: 4, deleted: 0, possible_doubles: 4 });
            expect(await cashRows()).toHaveLength(8);
          });

          type Said = [ago: number, amount: number, text: string];
          const every = (count: number, amount: number, text: string, step = 1): Said[] => Array.from({ length: count }, (_, n) => [1 + n * step, amount, text]);
          const shops = (who: string, count: number, from: number): Said[] => Array.from({ length: count }, (_, n) => [1 + (n % 24), from - n * 7, `Shop ${who}${n}`]);
          const fee = every(6, -32_000, 'Fee', 4);
          const card = every(6, -49_900, 'Yearly fee', 4);
          const dad = every(6, 200_000, 'Pix from dad', 4);
          const daily = every(20, 10, 'Yield');
          const three = (who: string): Said[] => [-100_000, -200_000, -300_000].map((amount) => [5, amount, `Pix ${who}`]);
          const monthly: Said[] = [[20, 5_000_000, 'Salary'], [19, -1_500_000, 'Rent'], [18, -55_900, 'Netflix']];
          const later: Said[] = [[5, 5_000_000, 'Salary'], [4, -1_500_000, 'Rent'], [3, -55_900, 'Netflix']];
          const bill = (...days: number[]): Said[] => days.flatMap((ago): Said[] => [[ago, -32_000, 'Fee'], [ago, -9900, 'Insurance'], [ago, -5000, 'SMS notice']]);
          const cases: Record<string, [Said[], Said[]]> = {
            'three charges on one day': [bill(5), [...bill(5), ...shops('n', 60, -1001)]],
            'three charges on one day of every month': [bill(5, 35, 65, 95), [...bill(5, 35, 65, 95), ...shops('n', 60, -1001)]],
            'the old one had only the monthly fee': [fee, [...fee, ...shops('n', 40, -1001)]],
            'the new one has only the monthly fee': [[...fee, ...shops('o', 40, -1000)], fee],
            'the monthly fee on two busy ones': [[...fee, ...shops('o', 40, -1000)], [...fee, ...shops('n', 40, -1001)]],
            'two cards with a yearly fee in instalments': [card, [...card, ...shops('n', 60, -1001)]],
            'pocket money to two children': [dad, [...dad, ...shops('n', 10, -1001)]],
            'a daily yield of 0.01': [daily, [...daily, ...shops('n', 10, -1001)]],
            'a daily yield and nothing else': [daily, daily],
            'one equal payment each': [[[5, -32_000, 'Fee']], [[5, -32_000, 'Fee']]],
            'one equal payment of many': [[[5, -32_000, 'Fee']], [[5, -32_000, 'Fee'], ...shops('n', 30, -1001)]],
            'one equal amount with another text': [[[5, -32_000, 'Fee A']], [[5, -32_000, 'Fee B'], ...shops('n', 30, -1001)]],
            'three equal amounts on one day with other texts': [three('Bia'), [...three('Eva'), ...shops('n', 30, -1001)]],
            'nothing in common': [shops('o', 30, -1000), shops('n', 30, -1001)],
            'salary, rent and subscriptions moved to a new bank': [[...monthly, ...shops('o', 8, -1000)], [...later, ...shops('n', 8, -1001)]],
          };
          for (const [name, [before, now]] of Object.entries(cases))
            for (const known of [false, true])
              it(`two real accounts, ${known ? 'known by their number' : 'nobody says whose'}: ${name}`, async () => {
                const said = (account: string, number: string, rows: Said[]) =>
                  rows.map(([ago, amount, text], n) => (known ? pix(account, `${account}${n}`, amount, day(ago), number, text) : up(account, `${account}${n}`, amount, day(ago), text)));
                await linkTo(cash, 'O');
                upstream.O = said('O', '12345-6', before);
                await sync(true);
                await linkTo(cash, 'M');
                upstream.M = said('M', '65432-1', now);
                expect(await sync(reimport)).toMatchObject({ added: now.length, deleted: 0 });
                expect(await sync(true)).toMatchObject({ added: 0, deleted: 0 });
                expect(await cashRows()).toHaveLength(before.length + now.length);
              });
        });

        it('a new account of the budget for the new connection gets the rows', async () => {
          upstream.N2 = [up('N2', 'm-a', -20_000, day(2), 'Bank a'), up('N2', 'm-b', -1000, day(2), 'Bank b')];
          await pool.query('update transactions set deleted = true where account_id = $1', [one]);
          await pool.query('update accounts set deleted = true, connection_id = null, external_account_id = null, cleared_balance = 0, uncleared_balance = 0 where id = $1', [one]);
          await linkTo(cash, 'N2');
          expect(await sync(reimport)).toMatchObject({ added: 2, skipped_deleted: 0, possible_doubles: 0 });
        });
      });

      describe('the pending copy of a paid instalment (budget-kzix)', () => {
        for (const to of ['a linked', 'an unlinked'] as const)
          it(`is not imported when the paid one was moved to ${to} account, now or before it was paid`, async () => {
            const others = upstream.B1!;
            const target = to === 'a linked' ? two : cash;
            const bank = async (...rows: AggregatedTransaction[]) => {
              upstream.B1 = [...others, ...rows];
              return sync(reimport);
            };
            const paid = instalment('B1', 'paid', 'POSTED', day(20));
            const copy = instalment('B1', 'copy', 'PENDING', day(1));
            await bank(paid, instalment('B1', 'later', 'PENDING', day(20), 41));
            await move('paid', target);
            await move('later', target);
            const later = instalment('B1', 'later', 'POSTED', day(20), 41);
            const laterCopy = instalment('B1', 'laterCopy', 'PENDING', day(1), 41);
            // The bank sends the newest first.
            for (const rows of [[laterCopy, copy, later, paid], [paid, later, copy, laterCopy]])
              expect(await bank(...rows)).toMatchObject({ added: 0, deleted: 0, skipped_paid_installment: 2 });
          });

        it('is known by what is stored when the paid one is older than the pull', async () => {
          upstream.B1!.push(instalment('B1', 'paid', 'POSTED', day(DAILY_SYNC_DAYS + 5)));
          await sync();
          await move('paid', cash);
          upstream.B1 = [...upstream.B1!.filter((t) => t.externalId !== 'paid'), instalment('B1', 'copy', 'PENDING', day(1))];
          expect(await sync()).toMatchObject({ added: 0, deleted: 0, skipped_paid_installment: 1 });
        });

        it('is not imported when the first pull already has both, newest first; it is when the person deleted the paid one', async () => {
          upstream.B1!.push(instalment('B1', 'copy', 'PENDING', day(1)), instalment('B1', 'paid', 'POSTED', day(20)));
          expect(await sync(reimport)).toMatchObject({ added: 1, skipped_paid_installment: 1 });
          await ok('budget_transactions_delete', { id: await idOf('paid') });
          expect(await sync(reimport)).toMatchObject({ added: 1, skipped_deleted: 1, skipped_paid_installment: 0 });
        });

        it('is told from the instalment of another plan of the same amount, and of another card', async () => {
          upstream.B1!.push(instalment('B1', 'paid', 'POSTED', day(20)));
          upstream.B2!.push(instalment('B2', 'card two', 'POSTED', day(20), 60));
          await sync();
          await move('paid', two);
          await move('card two', one);
          upstream.B1!.push(
            instalment('B1', 'other day', 'PENDING', day(1), 50),
            instalment('B1', 'other shop', 'PENDING', day(1), 40, 'Books 02/03'),
            instalment('B1', 'same day, other card', 'PENDING', day(1), 60),
          );
          expect(await sync(reimport)).toMatchObject({ added: 3, deleted: 0, skipped_paid_installment: 0 });
          expect(await sync(reimport)).toMatchObject({ added: 0, deleted: 0, skipped_paid_installment: 0 });
        });
      });

      it('an empty answer deletes nothing, also not a moved row; a row missing from an answer with rows still goes (budget-yznv)', async () => {
        await move('a', two);
        await move('b', cash);
        const before = await live();
        const sent = upstream.B1!;
        upstream.B1 = [];
        // B2 answers as usual, and what it withdrew goes.
        upstream.B2 = [up('B2', 'd', -4000)];
        expect(await sync(reimport)).toMatchObject({ added: 1, deleted: 1, kept_empty_answer: 2 });
        expect(await live()).toEqual({ ...before, two: ['a -20000', 'd -4000'] });
        upstream.B1 = sent;
        expect(await sync(reimport)).toMatchObject({ added: 0, deleted: 0, skipped_deleted: 0, kept_empty_answer: 0 });
        withdraw('B1', 'a');
        expect(await sync(reimport)).toMatchObject({ deleted: 1, kept_empty_answer: 0 });
        expect(await live()).toEqual({ one: [], two: ['d -4000'], cash: ['b -1000'] });
      });

      it('after Fresh Start the moved row is still kept, and still withdrawn with its own bank account', async () => {
        await move('a', two);
        const { created } = await ok('budget_fresh_start', {});
        const inFresh = async () => (await pool.query("select split_part(import_id, ':', 2) as id from transactions where budget_id = $1 and not deleted and import_id is not null order by 1", [created.id])).rows.map((r) => r.id);
        const syncFresh = () => sync(reimport);
        expect(await syncFresh()).toMatchObject({ deleted: 0, added: 0 });
        expect(await inFresh()).toEqual(['a', 'b', 'c']);
        withdraw('B1', 'a');
        expect(await syncFresh()).toMatchObject({ deleted: 1 });
        expect(await inFresh()).toEqual(['b', 'c']);
        expect((await live()).two).toEqual(['a -20000', 'c -3000']);
      });
    });
  }

  it('an empty answer for the last days deletes nothing while a long history import goes on (budget-yznv)', async () => {
    await pool.query("insert into connection_account_backfill (account_id, cursor, before_date, rows_pulled) values ($1, 'next', $2, 1)", [one, day(100)]);
    const old = up('B1', 'old', -5000, day(200));
    const result = await syncConnectionTransactions({
      userId: b.userId,
      connectionId,
      aggregator: {
        environment: 'production',
        listExternalAccounts: async () => [],
        listTransactions: async (account: string, { cursor }: { cursor?: string }) => ({ transactions: account === 'B2' ? upstream.B2! : cursor ? [old] : [], hasMore: false }),
      } as unknown as BankAggregator,
    });
    expect(result).toMatchObject({ added: 1, deleted: 0, kept_empty_answer: 2 });
    expect(await live()).toEqual({ one: ['a -20000', 'b -1000', 'old -5000'], two: ['c -3000'], cash: [] });
  });

  for (const order of ['moved, then linked', 'linked, then moved'] as const)
    it(`a row ${order} as a transfer keeps its other side, also when the bank withdraws it`, async () => {
      upstream.B2!.push(up('B2', 'in', 20_000));
      await sync();
      const linked = async () => (await pool.query('select transfer_transaction_id as peer from transactions where id = $1', [await idOf('a')])).rows[0].peer !== null;
      if (order === 'moved, then linked') {
        if (await linked()) await ok('budget_transfers_unlink', { transaction_ids: [await idOf('a')] });
        await move('a', cash);
      }
      if (!(await linked())) await ok('budget_transfers_link', { links: [{ transaction_id: await idOf('a'), counterpart_id: await idOf('in') }] });
      if (order === 'linked, then moved') await move('a', cash);
      const pair = async () =>
        (
          await pool.query(
            "select split_part(import_id, ':', 2) as id, account_id, transfer_account_id, transfer_transaction_id from transactions where budget_id = $1 and transfer_transaction_id is not null and not deleted order by 1",
            [b.budgetId],
          )
        ).rows;
      const before = await pair();
      expect(before).toMatchObject([
        { id: 'a', account_id: cash, transfer_account_id: two },
        { id: 'in', account_id: two, transfer_account_id: cash },
      ]);
      await sync();
      expect(await pair()).toEqual(before);
      withdraw('B1', 'a');
      expect(await sync()).toMatchObject({ deleted: 0 });
      expect(await pair()).toEqual(before);
    });

  it('random moves, edits, withdrawals and syncs: every live row is where the person left it, and goes only when its own bank account drops it', async () => {
    let seed = 5;
    const rnd = (n: number) => Math.floor(((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x80000000) * n);
    let [moves, withdrawn] = [0, 0];
    await linkTo(two, 'B2', await connect());
    const ids = [connectionId, (await pool.query('select connection_id as id from accounts where id = $1', [two])).rows[0].id as string];
    const where = new Map([['a', one], ['b', one], ['c', two]]);
    /** Rows no longer sent, by the bank account that dropped them: they go with its next answer that has rows. */
    const dropped = { B1: new Set<string>(), B2: new Set<string>() };
    for (let step = 0; step < 60; step++) {
      const bank = rnd(2) ? 'B1' : 'B2';
      const [bankId] = [...where.keys()].slice(rnd(Math.max(where.size, 1)));
      if (bankId && rnd(2)) {
        const target = [one, two, cash][rnd(3)]!;
        if (where.get(bankId) !== target) moves += 1;
        await move(bankId, target);
        where.set(bankId, target);
      }
      if (rnd(2)) {
        upstream[bank]!.push(up(bank, `n${step}`, -100 - step));
        where.set(`n${step}`, bank === 'B1' ? one : two);
      }
      const gone = rnd(4) === 0 ? upstream[bank]!.at(rnd(upstream[bank]!.length || 1)) : undefined;
      if (gone) {
        withdraw(bank, gone.externalId);
        dropped[bank].add(gone.externalId);
        withdrawn += 1;
      }
      for (const from of ['B1', 'B2'] as const) if (upstream[from]!.length > 0) for (const id of dropped[from]) where.delete(id);
      for (const id of rnd(2) ? ids : [...ids].reverse()) await syncOf(id, rnd(5) === 0);
      const { rows } = await pool.query("select split_part(import_id, ':', 2) as id, account_id from transactions where budget_id = $1 and not deleted", [b.budgetId]);
      expect({ step, rows: rows.map((r) => `${r.id} ${r.account_id}`).sort() }).toEqual({ step, rows: [...where].map(([id, account]) => `${id} ${account}`).sort() });
    }
    expect(Math.min(moves, withdrawn)).toBeGreaterThan(5);
  }, 60_000);
});
