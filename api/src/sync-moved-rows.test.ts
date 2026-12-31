/**
 * A bank row belongs to the bank account it came from, wherever the person moved it (budget-qwqa): only a sync of that bank account
 * may decide that the bank withdrew it, and then it goes from the account it is in now.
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
        listTransactions: async (account: string) => ({ transactions: structuredClone(upstream[account] ?? []), hasMore: false }),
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
    await linkTo(one, 'B1');
    await linkTo(two, 'B2');
    upstream = { B1: [up('B1', 'a', -20_000), up('B1', 'b', -1000)], B2: [up('B2', 'c', -3000)] };
    await sync();
    expect(await live()).toEqual({ one: ['a -20000', 'b -1000'], two: ['c -3000'], cash: [] });
  });
  // The budgets Fresh Start made.
  afterEach(async () => void (await pool.query('delete from budgets where owner_user_id = $1 and id <> $2', [b.userId, b.budgetId])));
  afterAll(cleanupFixtures);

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

      it('the same bank account connected again, with new ids: each row is replaced once, a row with no new one stays', async () => {
        upstream.B1 = [up('B1', 'a', -20_000), up('B1', 'b', -1000), up('B1', 'coffee1', -700, day(3), 'Coffee'), up('B1', 'coffee2', -700, day(3), 'Coffee')];
        await sync();
        await linkTo(one, 'N1');
        upstream.N1 = [up('N1', 'na', -20_000, day(2), 'Bank a'), up('N1', 'ncoffee1', -700, day(3), 'Coffee')];
        for (let n = 0; n < 2; n++) {
          await sync(reimport);
          const { one: rows } = await live();
          expect(rows.filter((r) => r.endsWith('-20000'))).toEqual(['na -20000']);
          expect(rows.filter((r) => r.endsWith('-700'))).toHaveLength(2);
          expect(rows).toContain('b -1000');
        }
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
        if (where.delete(gone.externalId)) withdrawn += 1;
      }
      for (const id of rnd(2) ? ids : [...ids].reverse()) await syncOf(id, rnd(5) === 0);
      const { rows } = await pool.query("select split_part(import_id, ':', 2) as id, account_id from transactions where budget_id = $1 and not deleted", [b.budgetId]);
      expect({ step, rows: rows.map((r) => `${r.id} ${r.account_id}`).sort() }).toEqual({ step, rows: [...where].map(([id, account]) => `${id} ${account}`).sort() });
    }
    expect(Math.min(moves, withdrawn)).toBeGreaterThan(5);
  }, 60_000);
});
