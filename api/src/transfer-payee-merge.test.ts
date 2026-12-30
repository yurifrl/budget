/**
 * Taking a transfer link back after the payee the row had was merged into another (budget-pamj). Whatever takes it back, the row ends
 * where it would be had it never been linked: on the kept payee, and on its own payee again once the merge is undone.
 */
import { afterAll, beforeEach, describe, expect, it } from 'bun:test';
import { Hono } from 'hono';

import { contracts } from '@shared/contracts/budget';
import { contracts as categorizeContracts } from '@shared/contracts/categorize';
import budget from './budget';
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
});
