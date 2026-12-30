/**
 * Taking a transfer link back after the payee the row had was merged into another (budget-pamj). Whatever takes it back, the row ends
 * where it would be had it never been linked: on the kept payee, and on its own payee again once the merge is undone.
 */
import { afterAll, beforeEach, describe, expect, it } from 'bun:test';
import { Hono } from 'hono';

import { contracts } from '@shared/contracts/budget';
import { contracts as categorizeContracts } from '@shared/contracts/categorize';
import budget, { findRowsOnMergedPayees, unlinkTransfers } from './budget';
import categorize from './categorize/router';
import { cleanupFixtures, newAccount, newBudget, newPayee, newTransaction, type BudgetFixture } from './categorize/testing';
import { fillBankColumns } from './connections/testing';
import { pool } from './core/db';
import { dbReady } from './core/test-gate';
import { makeOpCaller } from './core/test-op';
import { httpOnError } from './core/validate';
import type { IdentityUser } from './user';

let b: BudgetFixture;
const app = new Hono();
app.onError(httpOnError);
app.use('*', (c, next) => {
  c.set('user', { id: b.userId, email: 'pamj@syscd.local', googleSub: null, role: 'user', status: 'active' } satisfies IdentityUser);
  return next();
});
app.route('/', budget);
app.route('/categorize', categorize);
const op = makeOpCaller(app, [...contracts, ...categorizeContracts]);
const ok = async (name: Parameters<typeof op>[0], input: Record<string, unknown>) => {
  const res = await op(name, { budget_id: b.budgetId, ...input });
  expect(res.status, JSON.stringify(res.json)).toBeLessThan(300);
  return res.json;
};

describe.skipIf(!dbReady)('a link taken back after its payee was merged (budget-pamj)', () => {
  let nubank: string;
  let shop: string;
  let kept: string;
  let last: string;
  let received: string;
  let out: string;
  let inn: string;

  /** A synced row, as the bank sent it. */
  const synced = async (accountId: string, amount: number, payeeId: string) => {
    const id = await newTransaction({ budgetId: b.budgetId, accountId, payeeId, amount, date: '2026-11-01' });
    await pool.query(
      `insert into connection_transactions (transaction_id, budget_id, provider, external_transaction_id, last_synced_payload, raw_payload)
       select t.id, t.budget_id, 'pluggy', t.id, jsonb_build_object('payee', p.name), '{"category":"Transfers"}' from transactions t join payees p on p.id = t.payee_id where t.id = $1`,
      [id],
    );
    await fillBankColumns(pool, [id]);
    await pool.query(
      "update transactions t set import_id = 'pluggy:' || t.id, import_payee_name = p.name, import_payee_name_original = p.name from payees p where p.id = t.payee_id and t.id = $1",
      [id],
    );
    return id;
  };
  const merge = async (source: string, target: string) => (await ok('budget_payees_merge_many', { target_id: target, source_ids: [source] })).merge_id as string;
  const undoMerge = (mergeId: string) => ok('budget_payees_merge_undo', { merge_id: mergeId });
  /** The row's payee, and the payee name its last sync is said to have written. */
  const at = async (id: string) =>
    (
      await pool.query(
        `select t.payee_id, t.transfer_transaction_id as peer, cs.synced_payee_name as synced from transactions t left join connection_transactions cs on cs.transaction_id = t.id where t.id = $1`,
        [id],
      )
    ).rows[0];

  beforeEach(async () => {
    b = await newBudget('pamj');
    nubank = await newAccount(b.budgetId, 'Nubank');
    shop = await newPayee(b.budgetId, 'Pix Ana');
    kept = await newPayee(b.budgetId, 'Ana');
    last = await newPayee(b.budgetId, 'Ana Silva');
    out = await synced(b.accountId, -50_000, shop);
    received = await newPayee(b.budgetId, 'Received');
    inn = await synced(nubank, 50_000, received);
  });
  afterAll(cleanupFixtures);

  /** Each way to link the row, giving the way that takes it back. */
  const byHand = async () => {
    await ok('budget_transfers_link', { links: [{ transaction_id: out, counterpart_id: inn }] });
    return () => ok('budget_transfers_unlink', { transaction_ids: [out] });
  };
  const ways: Record<string, () => Promise<() => Promise<unknown>>> = {
    'unlinked by hand': byHand,
    'unlinked from the other row': async () => {
      await byHand();
      return () => ok('budget_transfers_unlink', { transaction_ids: [inn] });
    },
    'a card answer undone': async () => {
      const { assignment_id } = await ok('budget_transfers_answer_rows', { transaction_ids: [out] });
      return () => ok('budget_transfers_assignment_undo', { assignment_id });
    },
    'an assignment with a created side undone': async () => {
      await pool.query('update transactions set deleted = true where id = $1', [inn]);
      const { assignment_id } = await ok('budget_transfers_assign', { account_id: nubank, rows: [{ transaction_id: out }] });
      return () => ok('budget_transfers_assignment_undo', { assignment_id });
    },
    'a transfer accepted in Categorize undone': async () => {
      await ok('categorize_accept', { items: [{ transaction_id: out, transfer_account_id: nubank }] });
      return () => ok('categorize_undo', { transaction_ids: [out] });
    },
    'the other row deleted': async () => {
      await byHand();
      return () => ok('budget_transactions_delete', { id: inn });
    },
    'the other row made an ordinary payment': async () => {
      await byHand();
      return () => ok('budget_transactions_update', { id: inn, patch: { payee_id: last } });
    },
  };

  for (const [name, linkIt] of Object.entries(ways)) {
    it(`${name}: the kept payee, through a second merge too, and each merge undone gives back the one before`, async () => {
      const takeBack = await linkIt();
      expect((await at(out)).peer).not.toBeNull();
      const first = await merge(shop, kept);
      const second = await merge(kept, last);
      await takeBack();
      expect(await at(out)).toEqual({ payee_id: last, peer: null, synced: 'Ana Silva' });
      await undoMerge(second);
      expect(await at(out)).toEqual({ payee_id: kept, peer: null, synced: 'Ana' });
      await undoMerge(first);
      expect(await at(out)).toEqual({ payee_id: shop, peer: null, synced: 'Pix Ana' });
    });
  }

  it('a merge undone before the link is taken back leaves the row its own payee', async () => {
    const takeBack = await byHand();
    await undoMerge(await merge(shop, kept));
    await takeBack();
    expect(await at(out)).toEqual({ payee_id: shop, peer: null, synced: 'Pix Ana' });
  });

  it('a payee deleted after its merge was undone is not taken for a merged one', async () => {
    const takeBack = await byHand();
    await undoMerge(await merge(shop, kept));
    await ok('budget_payees_delete', { id: shop });
    await takeBack();
    expect(await at(out)).toMatchObject({ payee_id: shop, peer: null });
  });

  it('"Not a transfer" and taking it back follow a merge like any row', async () => {
    await ok('budget_transfers_mark', { transaction_ids: [out], state: 'dismissed' });
    const first = await merge(shop, kept);
    await ok('budget_transfers_mark', { transaction_ids: [out], state: null });
    expect(await at(out)).toEqual({ payee_id: kept, peer: null, synced: 'Ana' });
    await undoMerge(first);
    expect(await at(out)).toEqual({ payee_id: shop, peer: null, synced: 'Pix Ana' });
  });

  it('a row released before the merge is linked again by the row that released it, not doubled', async () => {
    await byHand();
    const transferPayee = (await at(out)).payee_id;
    const text = await newPayee(b.budgetId, 'Received by Pix');
    await ok('budget_transactions_update', { id: out, patch: { payee_id: last } });
    expect(await at(inn)).toMatchObject({ payee_id: received, peer: null });
    await merge(received, text);
    await ok('budget_transactions_update', { id: out, patch: { payee_id: transferPayee } });
    expect((await at(out)).peer).toBe(inn);
  });

  it('a duplicate kept and undone after the merge: the bank row is on the kept payee, then on its own', async () => {
    await pool.query('update transactions set deleted = true where id = $1', [inn]);
    await ok('budget_transfers_create_peers', { payee_id: shop, account_id: nubank, transaction_ids: [out] });
    const created = (await at(out)).peer as string;
    const text = await newPayee(b.budgetId, 'Pix recebido');
    const bank = await synced(nubank, 50_000, text);
    const { step_id } = await ok('budget_duplicates_keep_bank_row', { reconciliation_id: created, bank_transaction_id: bank });
    const first = await merge(text, kept);
    await ok('budget_duplicates_undo', { step_id });
    expect(await at(bank)).toEqual({ payee_id: kept, peer: null, synced: 'Ana' });
    await undoMerge(first);
    expect(await at(bank)).toEqual({ payee_id: text, peer: null, synced: 'Pix recebido' });
  });

  it('a step of many links looks the merges up once, and ends as if each link were taken back alone (budget-fonv)', async () => {
    const payees = [shop, kept, last, received];
    const outs = [out];
    await byHand();
    for (let n = 0; n < 11; n++) {
      const from = await synced(b.accountId, -1000 * (n + 1), payees[n % 4]!);
      outs.push(from);
      // Every third one has no row on the other side: the link makes it.
      if (n % 3 === 0) await ok('budget_transfers_assign', { account_id: nubank, rows: [{ transaction_id: from }] });
      else await ok('budget_transfers_link', { links: [{ transaction_id: from, counterpart_id: await synced(nubank, 1000 * (n + 1), payees[(n + 1) % 4]!) }] });
    }
    await merge(shop, kept);
    await merge(received, last);
    await merge(kept, last);

    /** Everything a step leaves behind, then rolled back. */
    const after = async (steps: string[][]) => {
      const client = await pool.connect();
      const read = async (sql: string) => (await client.query(sql, [b.budgetId])).rows;
      let lookups = 0;
      const counting = new Proxy(client, {
        get: (target, key) => {
          const value = Reflect.get(target, key);
          if (key !== 'query') return typeof value === 'function' ? value.bind(target) : value;
          return (...args: Parameters<typeof client.query>) => {
            if (String(args[0]).includes('merge_steps')) lookups += 1;
            return target.query(...args);
          };
        },
      });
      try {
        await client.query('begin');
        let unlinked = 0;
        for (const ids of steps) unlinked += await unlinkTransfers(counting, b.budgetId, ids);
        return {
          lookups,
          left: {
            unlinked,
            rows: await read('select id, payee_id, category_id, transfer_account_id, transfer_transaction_id, deleted from transactions where budget_id = $1 order by id'),
            shadows: await read('select transaction_id, blocked, synced_payee_name, last_synced_payload from connection_transactions where budget_id = $1 order by 1'),
            marks: await read('select transaction_id, state from transfer_marks where budget_id = $1 order by 1'),
            links: await read('select transaction_id from transfer_links where budget_id = $1 order by 1'),
            merges: await read('select merge_id, transaction_id, source_payee_id from payee_merge_transactions where budget_id = $1 order by 1, 2'),
            accounts: await read('select id, cleared_balance, uncleared_balance from accounts where budget_id = $1 order by id'),
          },
        };
      } finally {
        await client.query('rollback');
        client.release();
      }
    };
    const together = await after([outs]);
    const alone = await after(outs.map((id) => [id]));
    expect(together.left).toEqual(alone.left);
    expect(together.left.unlinked).toBe(12);
    expect(new Set(together.left.rows.filter((r) => !r.deleted).map((r) => r.payee_id))).toEqual(new Set([last]));
    expect([together.lookups, alone.lookups]).toEqual([1, 12]);
  });

  describe('rows left on the merged payee before the fix', () => {
    const command = async () => {
      const run = Bun.spawn(['bun', 'src/balances.ts', 'stuck-payees'], { cwd: `${import.meta.dir}/..`, env: { ...process.env, DATABASE_URL: pool.options.connectionString! }, stdout: 'pipe', stderr: 'pipe' });
      const printed = await new Response(run.stdout).text();
      expect(await run.exited).toBe(0);
      return printed.split('\n');
    };
    /** What taking a link back did then: the row gets its payee from before the link, merged or not. */
    const oldUndo = (ids: string[], payeeId: string) => pool.query('update transactions set payee_id = $2, transfer_transaction_id = null where id = any($1)', [ids, payeeId]);

    it('are listed with the payee before and the one it was merged into, and nothing is changed', async () => {
      await byHand();
      const first = await merge(shop, kept);
      expect(await findRowsOnMergedPayees(pool, 50, b.budgetId)).toEqual([]);
      await oldUndo([out], shop);
      const row = { budget_id: b.budgetId, budget_rows: 1, budget_deleted_rows: 0, transaction_id: out, date: '2026-11-01', amount: -50_000, deleted: false, payee_before: 'Pix Ana', merged_into: 'Ana', merged_into_deleted: false };
      expect(await findRowsOnMergedPayees(pool, 50, b.budgetId)).toEqual([row]);
      const second = await merge(kept, last);
      expect(await findRowsOnMergedPayees(pool, 50, b.budgetId)).toEqual([{ ...row, merged_into_deleted: true }]);
      const printed = await command();
      expect(printed).toContain(`budget ${b.budgetId}: 1 rows on a merged payee, 0 of them deleted rows`);
      expect(printed).toContain(`${out}\t2026-11-01\t-50000\tPix Ana\tAna (deleted too)`);
      expect(await at(out)).toMatchObject({ payee_id: shop });
      await undoMerge(second);
      await undoMerge(first);
      expect(await findRowsOnMergedPayees(pool, 50, b.budgetId)).toEqual([]);
    }, 20_000);

    it('are cut at 50 a budget, saying so, with deleted rows counted', async () => {
      const ids = [out];
      for (let i = 0; i < 50; i++) ids.push(await newTransaction({ budgetId: b.budgetId, accountId: b.accountId, payeeId: shop, amount: -1000, date: '2026-10-01' }));
      await merge(shop, kept);
      await oldUndo(ids, shop);
      await pool.query('update transactions set deleted = true where id = $1', [out]);
      const printed = await command();
      const start = printed.indexOf(`budget ${b.budgetId}: 51 rows on a merged payee, 1 of them deleted rows`);
      expect(start).toBeGreaterThanOrEqual(0);
      expect(printed[start + 2]).toBe(`${out} (deleted row)\t2026-11-01\t-50000\tPix Ana\tAna`);
      expect(printed[start + 52]).toBe('only the newest 50 of 51 rows are listed');
    }, 20_000);

    it('none: the command says 0 rows', async () => {
      await cleanupFixtures();
      // What an interrupted run left in this test database.
      for (const r of await findRowsOnMergedPayees(pool, 1000)) await pool.query('delete from transactions where id = $1', [r.transaction_id]);
      expect(await command()).toEqual(['rows on a merged payee, all budgets: 0 rows', '']);
    }, 20_000);
  });
});
