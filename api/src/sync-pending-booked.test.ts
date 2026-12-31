/** A bank may book a pending payment under a new id, also on a day before the ones a sync reads (budget-7klb). It is there once. */
import { afterAll, beforeEach, describe, expect, it } from 'bun:test';
import { Hono } from 'hono';

import { contracts } from '@shared/contracts/budget';
import { newId } from '@shared/id';
import budget, { findBalanceDrift } from './budget';
import { cleanupFixtures, newAccount, newBudget, type BudgetFixture } from './categorize/testing';
import * as connections from './connections/store';
import { aDayLater } from './connections/testing';
import { DAILY_SYNC_DAYS, syncConnectionTransactions } from './connections/sync';
import type { BankAggregator, ListTransactionsInput } from './connections/types';
import { pool } from './core/db';
import { dbReady } from './core/test-gate';
import { makeOpCaller } from './core/test-op';
import { httpOnError } from './core/validate';
import type { IdentityUser } from './user';

const day = (ago: number) => new Date(Date.now() - ago * 86_400_000).toISOString().slice(0, 10);
type Sent = { id: string; ago: number; amount: number; pending?: boolean; text?: string };

describe.skipIf(!dbReady)('a pending payment booked under a new id (budget-7klb)', () => {
  let b: BudgetFixture;
  let connectionId: string;
  let bank: Sent[];
  let cutShort: boolean;
  const other: Sent = { id: 'other', ago: 1, amount: -100 };
  /** A row from long ago: the budget has the days since. Without it, as when the account was linked a few days ago, null. */
  let oldest: Sent | null;

  const sync = async (ignoreWatermark = false) => {
    const result = await syncConnectionTransactions({
      userId: b.userId,
      connectionId,
      ignoreWatermark,
      aggregator: {
        environment: 'production',
        listExternalAccounts: async () => [],
        listAccountIdentities: async () => [],
        listTransactions: async (account: string, { from, to }: ListTransactionsInput) => ({
          transactions: [...bank, ...(oldest ? [oldest] : [])]
            .filter(({ ago }) => (!from || day(ago) >= from) && (!to || day(ago) <= to))
            .map(({ id, ago, amount, pending = false, text = 'Shop' }) => ({
              externalId: id,
              externalAccountId: account,
              description: text,
              amount,
              cleared: !pending,
              date: day(ago),
              currencyCode: null,
              raw: { id, accountId: account, description: text, date: `${day(ago)}T12:00:00.000Z`, amount: amount / 1000, status: pending ? 'PENDING' : 'POSTED' },
            })),
          hasMore: cutShort,
        }),
      } as unknown as BankAggregator,
    });
    expect(result.failed).toBe(0);
    expect(await findBalanceDrift(pool, b.budgetId)).toEqual([]);
    return result;
  };
  const app = new Hono();
  app.onError(httpOnError);
  app.use('*', (c, next) => {
    c.set('user', { id: b.userId, email: 'pending@syscd.local', googleSub: null, role: 'user', status: 'active' } satisfies IdentityUser);
    return next();
  });
  app.route('/', budget);
  const op = makeOpCaller(app, contracts);
  const ok = async (name: Parameters<typeof op>[0], input: Record<string, unknown>) => {
    const res = await op(name, { budget_id: b.budgetId, ...input });
    expect(res.status, JSON.stringify(res.json)).toBeLessThan(300);
  };
  /** The live rows but `other`, by bank id. */
  const live = async () =>
    (
      await pool.query<{ id: string; bank_id: string; amount: number; memo: string | null; account_id: string; approved: boolean; cleared: string; transfer: string | null }>(
        `select t.id, s.external_transaction_id as bank_id, t.amount::int, t.memo, t.account_id, t.approved, t.cleared, t.transfer_transaction_id as transfer
           from connection_transactions s join transactions t on t.id = s.transaction_id
          where t.budget_id = $1 and not t.deleted and s.external_transaction_id not in ('other', 'oldest') order by 2`,
        [b.budgetId],
      )
    ).rows;
  const ids = async () => (await live()).map((r) => r.bank_id);
  const pending = (id: string, ago: number, amount = -700): Sent => ({ id, ago, amount, pending: true });
  const posted = (id: string, ago: number, amount = -700): Sent => ({ id, ago, amount });
  /** The bank has `before`, then `after`: what one sync makes of it, and nothing changes in the two after it. */
  const change = async (before: Sent[], after: Sent[], meanwhile = async () => {}) => {
    bank = [other, ...before];
    await sync();
    await meanwhile();
    bank = [other, ...after];
    await sync();
    const now = await live();
    for (const reimport of [false, true]) {
      await aDayLater(b.budgetId);
      await sync(reimport);
      expect(await live()).toEqual(now);
    }
    return now;
  };

  beforeEach(async () => {
    b = await newBudget('pending');
    cutShort = false;
    oldest = { id: 'oldest', ago: 55, amount: -50 };
    connectionId = (
      await connections.upsertConnection({ userId: b.userId, provider: 'pluggy', externalId: `item-${newId()}`, clientUserId: b.userId, status: 'connected', environment: 'production' })
    ).id;
    await pool.query('update connections set sync_window_days = 0 where id = $1', [connectionId]);
    await pool.query("update accounts set connection_id = $1, external_account_id = $2, currency = 'BRL' where id = $3", [connectionId, `B-${newId()}`, b.accountId]);
  });
  afterAll(cleanupFixtures);

  for (const [was, now] of [
    [25, 33],
    [29, 31],
    [20, 30],
    [3, 1],
  ] as const)
    it(`${was} days old and booked ${now} days ago: the same row, to be reviewed again`, async () => {
      let id = '';
      const rows = await change([pending('p', was)], [posted('b', now)], async () => {
        id = (await live())[0]!.id;
        await ok('budget_transactions_update', { id, patch: { category_id: b.food, approved: true } });
      });
      expect(rows).toMatchObject([{ id, bank_id: 'b', amount: -700, cleared: 'cleared', approved: false }]);
      expect((await pool.query('select category_id, date::text from transactions where id = $1', [id])).rows).toEqual([{ category_id: b.food, date: day(now) }]);
    });

  it('keeps the account and the notes the person gave it', async () => {
    const elsewhere = await newAccount(b.budgetId, 'Elsewhere');
    const rows = await change([pending('p', 25)], [posted('b', 33)], async () => ok('budget_transactions_update', { id: (await live())[0]!.id, patch: { account_id: elsewhere, memo: 'mine' } }));
    expect(rows).toMatchObject([{ bank_id: 'b', memo: 'mine', account_id: elsewhere, cleared: 'cleared' }]);
  });

  it('stays linked as a transfer', async () => {
    const other = await newAccount(b.budgetId, 'Other');
    const rows = await change([pending('p', 25)], [posted('b', 33)], async () => {
      await ok('budget_transactions_create', { txn: { account_id: other, date: day(25), payee: 'In', category_id: null, memo: '', outflow: 0, inflow: 700, cleared: 'cleared', approved: true, flag: null, repeat: '' } });
      const { rows: made } = await pool.query<{ id: string }>('select id from transactions where account_id = $1', [other]);
      await ok('budget_transfers_link', { links: [{ transaction_id: (await live())[0]!.id, counterpart_id: made[0]!.id }] });
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ bank_id: 'b', transfer: expect.any(String) });
  });

  for (const now of [33, 20])
    it(`two equal payments of one day, booked ${now} days ago, stay two`, async () => {
      expect((await change([pending('p1', 25), pending('p2', 25)], [posted('b1', now), posted('b2', now)])).map((r) => r.bank_id)).toEqual(['b1', 'b2']);
    });

  it('one pending and two booked of its amount in the period: both come in and it goes', async () => {
    expect((await change([pending('p', 10)], [posted('b1', 12), posted('b2', 8)])).map((r) => r.bank_id)).toEqual(['b1', 'b2']);
  });

  it('one pending and two booked before the period: only the nearest comes in, also when the period has nothing else', async () => {
    for (const rest of [[other], []]) {
      bank = [other, pending('p', 25)];
      await sync();
      bank = [...rest, posted('b1', 33), posted('b2', 32)];
      await sync();
      expect(await ids()).toEqual(['b2']);
      await aDayLater(b.budgetId);
      await sync();
      expect(await ids()).toEqual(['b2']);
      await pool.query("delete from transactions where budget_id = $1 and import_id = 'pluggy:b2'", [b.budgetId]);
      await pool.query('update accounts set cleared_balance = cleared_balance + 700 where id = $1', [b.accountId]);
    }
  });

  it('one booked in the period and one before it: the one in the period is enough', async () => {
    bank = [other, pending('p', 25)];
    await sync();
    bank = [other, posted('in', 27), posted('before', 32)];
    await sync();
    expect(await ids()).toEqual(['in']);
  });

  for (const old of [1, 3])
    it(`${old} equal payments from before the account's first bank row: one at most, the nearest, stands for a pending one that is withdrawn`, async () => {
      // Rows of another bank account, so the first sync of this one reads the last days only; the balance was right as it was.
      oldest = null;
      await pool.query("update accounts set external_account_id = 'before' where id = $1", [b.accountId]);
      bank = [{ id: 'x', ago: 3, amount: -1 }];
      await sync();
      await pool.query('update accounts set external_account_id = $2 where id = $1', [b.accountId, `B-${newId()}`]);
      const left = [32, 33, 34].slice(0, old).map((ago) => posted(`old${ago}`, ago));
      bank = [other, pending('p', 26), ...left];
      await sync();
      expect(await ids()).toEqual(['p', 'x']);
      bank = [other, ...left];
      await sync();
      expect(await ids()).toEqual(['old32', 'x']);
      await aDayLater(b.budgetId);
      await sync();
      expect(await ids()).toEqual(['old32', 'x']);
    });

  it('a pending payment of an account linked a few days ago is there once, booked before its first bank row or not', async () => {
    for (const [n, ago] of [[1, 33], [2, 28]] as const) {
      oldest = null;
      await pool.query('update accounts set external_account_id = $2 where id = $1', [b.accountId, `B${n}-${newId()}`]);
      const left = [posted(`l${n}`, 36, -700 * n)];
      bank = [other, pending(`p${n}`, 26, -700 * n), ...(n === 1 ? [] : left)].map((r) => (r.id === 'other' ? { ...r, id: `other${n}` } : r));
      if (n === 1) await pool.query("insert into transactions (budget_id, account_id, date, amount, cleared, approved, memo) values ($1, $2, $3, 0, 'cleared', true, 'by hand')", [b.budgetId, b.accountId, day(40)]);
      await sync();
      const { id } = (await live()).find((r) => r.bank_id === `p${n}`)!;
      bank = [...bank.filter((r) => r.id !== `p${n}`), posted(`b${n}`, ago, -700 * n)];
      await sync();
      expect((await live()).filter((r) => r.amount === -700 * n)).toMatchObject([{ id, bank_id: `b${n}` }]);
    }
  });

  describe('rows a sync never deletes, among equal payments', () => {
    const edit = async (bankId: string, patch: Record<string, unknown>) => ok('budget_transactions_update', { id: (await live()).find((r) => r.bank_id === bankId)!.id, patch });
    const two = [pending('p1', 25), pending('p2', 24)];
    const seen = (rows: Awaited<ReturnType<typeof live>>) => rows.map((r) => [r.bank_id, r.amount, r.memo ?? '']);

    for (const [where, one, other2] of [
      ['in the period', 27, 22],
      ['before it', 33, 32],
    ] as const)
      it(`one edited, booked ${where}: it takes the nearest one, the other the other`, async () => {
        const rows = await change(two, [posted('b1', one), posted('b2', other2)], () => edit('p1', { memo: 'mine', approved: true }));
        const nearest = Math.abs(one - 25) <= Math.abs(other2 - 25) ? 'b1' : 'b2';
        expect(seen(rows)).toEqual(['b1', 'b2'].map((id) => [id, -700, id === nearest ? 'mine' : '']));
        expect(rows.map((r) => [r.approved, r.cleared])).toEqual([[false, 'cleared'], [false, 'cleared']]);
      });

    it('both edited: each keeps its own note', async () => {
      const rows = await change(two, [posted('b1', 33), posted('b2', 32)], async () => {
        await edit('p1', { memo: 'one' });
        await edit('p2', { memo: 'two' });
      });
      expect(rows.map((r) => r.memo).sort()).toEqual(['one', 'two']);
      expect(rows.map((r) => r.bank_id)).toEqual(['b1', 'b2']);
    });

    it('edited and moved', async () => {
      const elsewhere = await newAccount(b.budgetId, 'Elsewhere');
      const rows = await change(two, [posted('b1', 33), posted('b2', 32)], () => edit('p1', { memo: 'mine', account_id: elsewhere }));
      expect(rows).toHaveLength(2);
      expect(rows.filter((r) => r.memo === 'mine')).toMatchObject([{ account_id: elsewhere, amount: -700, cleared: 'cleared' }]);
    });

    it('with another amount: the bank\'s amount finds the payment, the person\'s stays', async () => {
      const rows = await change(two, [posted('b1', 33), posted('b2', 32)], () => edit('p1', { outflow: 650, inflow: 0 }));
      expect(rows.map((r) => r.amount).sort()).toEqual([-650, -700]);
      expect(rows.map((r) => r.bank_id)).toEqual(['b1', 'b2']);
    });

    it('a reconciled one stays reconciled and approved', async () => {
      const rows = await change(two, [posted('b1', 33), posted('b2', 32)], async () => {
        const id = (await live())[0]!.id;
        await pool.query("update transactions set cleared = 'reconciled', approved = true where id = $1", [id]);
        await pool.query('update accounts set uncleared_balance = uncleared_balance + 700, cleared_balance = cleared_balance - 700 where id = $1', [b.accountId]);
      });
      expect(rows).toHaveLength(2);
      expect(rows.filter((r) => r.cleared === 'reconciled')).toMatchObject([{ approved: true, amount: -700 }]);
    });

    for (const text of ['Shop', 'Shop, booked'])
      it(`one with a category and one split, booked as "${text}": each keeps its row and its work`, async () => {
        const three = [...two, pending('p3', 23)];
        let rows: Record<string, string> = {};
        const booked = [posted('b1', 33), posted('b2', 32), posted('b3', 31)].map((r) => ({ ...r, text }));
        const now = await change(three, booked, async () => {
          rows = Object.fromEntries((await live()).map((r) => [r.bank_id, r.id]));
          await edit('p1', { category_id: b.food, approved: true });
          await pool.query('insert into subtransactions (budget_id, transaction_id, amount, category_id) values ($1, $2, -500, $3), ($1, $2, -200, $4)', [b.budgetId, rows.p2, b.food, b.dining]);
        });
        expect(now).toHaveLength(3);
        const kept = now.filter((r) => r.id === rows.p1 || r.id === rows.p2);
        expect(kept.map((r) => [r.approved, r.cleared])).toEqual([[false, 'cleared'], [false, 'cleared']]);
        expect((await pool.query('select category_id from transactions where id = $1', [rows.p1])).rows).toEqual([{ category_id: b.food }]);
        expect((await pool.query('select amount::int, category_id from subtransactions where transaction_id = $1 and not deleted order by 1', [rows.p2])).rows).toEqual([
          { amount: -500, category_id: b.food },
          { amount: -200, category_id: b.dining },
        ]);
      });

    for (const what of ['flagged', 'moved to another account'] as const)
      it(`one ${what}: it keeps its row and that`, async () => {
        const elsewhere = await newAccount(b.budgetId, 'Elsewhere');
        let id = '';
        const now = await change(two, [posted('b1', 33), posted('b2', 32)], async () => {
          id = (await live()).find((r) => r.bank_id === 'p1')!.id;
          await edit('p1', what === 'flagged' ? { flag: 'red' } : { account_id: elsewhere });
        });
        expect(now.map((r) => r.bank_id)).toEqual(['b1', 'b2']);
        expect(now.filter((r) => r.id === id)).toMatchObject([{ approved: false, cleared: 'cleared', account_id: what === 'flagged' ? b.accountId : elsewhere }]);
        expect((await pool.query('select flag_color from transactions where id = $1', [id])).rows).toEqual([{ flag_color: what === 'flagged' ? 'red' : null }]);
      });

    it('one with a category still goes when the bank has nothing for it', async () => {
      bank = [other, ...two];
      await sync();
      await edit('p1', { category_id: b.food });
      bank = [other];
      await sync();
      await aDayLater(b.budgetId);
      await sync();
      expect(await ids()).toEqual([]);
    });

    it('the edited one leaves the nearest one to a row that has no other', async () => {
      // `b1` is nearest to `p2`, but the only one within reach of `p1`.
      const rows = await change([pending('p1', 21), pending('p2', 25)], [posted('b1', 18), posted('b2', 33)], () => edit('p2', { memo: 'mine' }));
      expect(seen(rows)).toEqual([['b1', -700, ''], ['b2', -700, 'mine']]);
    });

    it('nor does it take a later one that another needs when one from before the account\'s history is in its reach', async () => {
      oldest = null;
      const rows = await change([pending('p1', 12), pending('p2', 27)], [posted('b1', 18), posted('b2', 32)], () => edit('p2', { memo: 'mine' }));
      expect(seen(rows)).toEqual([['b1', -700, ''], ['b2', -700, 'mine']]);
    });

    it('one edited and only one booked: it takes it, and the untouched one goes', async () => {
      bank = [other, ...two];
      await sync();
      await edit('p1', { memo: 'mine' });
      bank = [other, posted('b', 32)];
      await sync();
      await aDayLater(b.budgetId);
      await sync();
      expect(seen(await live())).toEqual([['b', -700, 'mine']]);
    });
  });

  for (const again of [false, true])
    it(`a daily fare: none of the old ones comes in when a pending one is booked shortly after the account was ${again ? 'connected again' : 'linked to another bank account'}`, async () => {
      oldest = null;
      const fares = Array.from({ length: 45 }, (_, n) => posted(`f${n}`, n + 1, -500));
      if (again) {
        bank = [...fares.filter((f) => f.ago <= 40), posted('salary', 5, 9000), posted('rent', 6, -8000), posted('gas', 7, -3000)];
        await sync();
      } else {
        await pool.query("update accounts set external_account_id = 'before' where id = $1", [b.accountId]);
        bank = [{ id: 'x', ago: 3, amount: -1 }];
        await sync();
      }
      await pool.query('update accounts set external_account_id = $2 where id = $1', [b.accountId, `B-${newId()}`]);
      const now = again ? bank.map((r) => ({ ...r, id: `n-${r.id}` })) : fares;
      bank = [...now, pending('p', 26, -500)];
      await sync();
      const before = (await live()).length;
      bank = [...now, posted('b', 28, -500)];
      await sync();
      const rows = await ids();
      expect(rows).toHaveLength(before);
      expect(rows).toContain('b');
      expect(rows).not.toContain('p');
    });

  it('withdrawn after the bank was connected again: no old payment the budget has already stands for it, moved, deleted or by hand', async () => {
    const elsewhere = await newAccount(b.budgetId, 'Elsewhere');
    oldest = null;
    // Enough other payments to tell that it is the same bank account.
    const busy = [posted('salary', 5, 9000), posted('rent', 6, -8000), posted('gas', 7, -3000)];
    const fares = [32, 33, 34].map((ago) => posted(`f${ago}`, ago, -500));
    bank = [...busy, ...fares];
    await sync();
    const idOf = async (bankId: string) => (await live()).find((r) => r.bank_id === bankId)!.id;
    await ok('budget_transactions_update', { id: await idOf('f32'), patch: { account_id: elsewhere } });
    await ok('budget_transactions_delete', { id: await idOf('f33') });
    await ok('budget_transactions_create', { txn: { account_id: b.accountId, date: day(35), payee: 'Fare', category_id: null, memo: '', outflow: 500, inflow: 0, cleared: 'cleared', approved: true, flag: null, repeat: '' } });
    await pool.query('update accounts set external_account_id = $2 where id = $1', [b.accountId, `B-${newId()}`]);
    const now = [...busy, ...fares, posted('f35', 35, -500)].map((r) => ({ ...r, id: `n-${r.id}` }));
    bank = now;
    await sync();
    const before = await ids();
    bank = [...now, pending('p', 26, -500)];
    await sync();
    expect(await ids()).toHaveLength(before.length + 1);
    bank = now;
    await sync();
    await aDayLater(b.budgetId);
    await sync();
    expect(await ids()).toEqual(before);
  });

  describe('booked while no sync ran for more than 30 days', () => {
    /** Synced `ago` days ago with these rows, and not since, as when the account was closed or the bank gave no answer. */
    const syncedThen = async (ago: number, rows: Sent[]) => {
      bank = rows.map((r) => ({ ...r, ago: r.ago - ago }));
      await sync();
      await pool.query('update transactions set date = date - $2::int where budget_id = $1', [b.budgetId, ago]);
      await pool.query("update connection_transactions set synced_date = synced_date - $2::int, raw_received_at = raw_received_at - make_interval(days => $2) where budget_id = $1", [b.budgetId, ago]);
      await pool.query("update pluggy_transactions set bank_time = bank_time - make_interval(days => $2) where budget_id = $1", [b.budgetId, ago]);
    };
    const settled = async () => {
      await sync();
      const now = await live();
      for (const reimport of [false, true]) {
        await aDayLater(b.budgetId);
        await sync(reimport);
        expect(await live()).toEqual(now);
      }
      return now;
    };
    const first = posted('a', 60, -100);
    beforeEach(() => {
      oldest = null;
    });

    for (const moved of [false, true])
      it(`the first sync after it finds the pending row${moved ? ', moved to another account' : ''}`, async () => {
        const elsewhere = await newAccount(b.budgetId, 'Elsewhere');
        await syncedThen(45, [first, pending('p', 46)]);
        const { id } = (await live()).find((r) => r.bank_id === 'p')!;
        if (moved) await ok('budget_transactions_update', { id, patch: { account_id: elsewhere } });
        bank = [other, first, posted('b', 45)];
        expect((await settled()).filter((r) => r.amount === -700)).toMatchObject([{ id, bank_id: 'b', cleared: 'cleared', account_id: moved ? elsewhere : b.accountId }]);
      });

    it('two equal ones and only one booked: one takes it and the other stays', async () => {
      await syncedThen(45, [first, pending('p1', 46), pending('p2', 47)]);
      bank = [other, first, posted('b', 45)];
      await sync();
      await aDayLater(b.budgetId);
      await sync();
      expect((await ids()).filter((id) => id !== 'a')).toEqual(['b', expect.stringMatching(/^p/)]);
    });

    it('also when the person filled the time by hand up to a later day', async () => {
      await syncedThen(45, [first, pending('p', 46)]);
      await ok('budget_transactions_create', { txn: { account_id: b.accountId, date: day(20), payee: 'By hand', category_id: null, memo: '', outflow: 111, inflow: 0, cleared: 'reconciled', approved: true, flag: null, repeat: '' } });
      bank = [other, first, posted('b', 45), posted('in the filled time', 40, -300)];
      expect((await settledDaily()).filter((r) => r.bank_id !== 'a').map((r) => r.bank_id)).toEqual(['b']);
    });
    /** Without the re-import, which brings the filled time on purpose. */
    const settledDaily = async () => {
      for (let n = 0; n < 2; n += 1) {
        await sync();
        await aDayLater(b.budgetId);
      }
      return live();
    };
  });

  for (const moved of [false, true])
    it(`one booked under its own id before the period is known as booked${moved ? ', moved to another account' : ''}: it stands for no other payment later`, async () => {
      const elsewhere = await newAccount(b.budgetId, 'Elsewhere');
      bank = [other, pending('p', 28)];
      await sync();
      const { id } = (await live())[0]!;
      if (moved) await ok('budget_transactions_update', { id, patch: { account_id: elsewhere } });
      bank = [other, posted('p', 33)];
      await sync();
      expect((await pool.query('select status from pluggy_transactions where transaction_id = $1', [id])).rows).toEqual([{ status: 'POSTED' }]);
      // Four weeks later the bank shows `p` no longer, and another payment of the amount near its old day.
      await pool.query('update transactions set date = date - 28 where budget_id = $1', [b.budgetId]);
      await pool.query('update connection_transactions set synced_date = synced_date - 28 where budget_id = $1', [b.budgetId]);
      bank = [other, posted('another', 50)];
      await sync();
      expect(await live()).toMatchObject([{ id, bank_id: 'p' }]);
    });

  it('a moved row that took over an id is booked: it does not take the next one', async () => {
    const elsewhere = await newAccount(b.budgetId, 'Elsewhere');
    bank = [other, pending('p', 25)];
    await sync();
    const { id } = (await live())[0]!;
    await ok('budget_transactions_update', { id, patch: { account_id: elsewhere } });
    bank = [other, posted('b', 34)];
    await sync();
    const stored = async () =>
      (await pool.query('select p.status, s.synced_date::text, t.date::text from pluggy_transactions p join connection_transactions s using (transaction_id) join transactions t on t.id = p.transaction_id where p.transaction_id = $1', [id])).rows;
    expect(await stored()).toEqual([{ status: 'POSTED', synced_date: day(34), date: day(34) }]);
    // Weeks later the bank no longer shows `b`, and another payment of the amount comes.
    await pool.query('update transactions set date = date - 27 where budget_id = $1', [b.budgetId]);
    await pool.query('update connection_transactions set synced_date = synced_date - 27 where budget_id = $1', [b.budgetId]);
    bank = [other, posted('new', 3)];
    await sync();
    expect((await live()).map((r) => [r.bank_id, r.account_id])).toEqual([['b', elsewhere], ['new', b.accountId]]);
  });

  it('equal payments on several days: each pending one goes, also when the nearest day is needed by another', async () => {
    // `b1` is nearest to `p2`, but `b2` can only be `p2`.
    expect((await change([pending('p1', 14), pending('p2', 28)], [posted('b1', 22), posted('b2', 30)])).map((r) => r.bank_id)).toEqual(['b1', 'b2']);
  });

  it('two pending and one booked: one is left, as a day later', async () => {
    bank = [other, pending('p1', 25), pending('p2', 25)];
    await sync();
    bank = [other, posted('b', 33)];
    await sync();
    expect(await ids()).toEqual(['b', expect.stringMatching(/^p/)]);
    await aDayLater(b.budgetId);
    await sync();
    expect(await ids()).toEqual(['b']);
  });

  it('a deleted one is not taken over: the booked one comes in when it is in the period', async () => {
    const drop = async () => ok('budget_transactions_delete', { id: (await live())[0]!.id });
    expect((await change([pending('p', 10)], [posted('b', 12)], drop)).map((r) => r.bank_id)).toEqual(['b']);
  });

  it('one the bank still sends is not taken over, and an older booked one stays out', async () => {
    bank = [other, pending('p', 25)];
    await sync();
    bank = [other, pending('p', 25), posted('b', 33)];
    await sync();
    expect(await ids()).toEqual(['p']);
  });

  it('nothing is guessed from an answer that is cut short', async () => {
    bank = [other, pending('p', 25)];
    await sync();
    bank = [other, posted('b', 33)];
    cutShort = true;
    await sync();
    expect(await ids()).toEqual(['p']);
    cutShort = false;
    await sync();
    expect(await ids()).toEqual(['b']);
  });

  it('a withdrawn one still goes, and no other old row comes in', async () => {
    bank = [other, pending('p', 25)];
    await sync();
    bank = [other, posted('another amount', 33, -900), posted('too far', DAILY_SYNC_DAYS + 25)];
    await sync();
    await aDayLater(b.budgetId);
    await sync();
    expect(await ids()).toEqual([]);
  });
});
