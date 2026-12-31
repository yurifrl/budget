/**
 * Potential duplicates (budget-slqx): a reconciliation transfer and a real
 * imported row for the same money. DB-gated.
 */
import { fillBankColumns } from '../../connections/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { Hono } from 'hono';

import { contracts } from '../../catalog';
import { pool } from '../../core/db';
import { dbReady } from '../../core/test-gate';
import { makeOpCaller } from '../../core/test-op';
import { httpOnError } from '../../core/validate';
import type { IdentityUser } from '../../user';
import budget from '..';
import { newId } from '@shared/id';

const user: IdentityUser = { id: newId(), email: 'slqx-duplicates@syscd.local', googleSub: null, role: 'user', status: 'active' };
const app = new Hono();
app.onError(httpOnError);
app.use('*', (c, next) => {
  c.set('user', user);
  return next();
});
app.route('/', budget);
const op = makeOpCaller(app, contracts);

const B = newId();
const checking = newId();
const card = newId();
let seq = 0;

/** A synced bank row in an account of the budget. */
async function synced(account: string, amount: number, date: string, text: string): Promise<string> {
  const p = await pool.query<{ id: string }>(
    `INSERT INTO payees (budget_id, name) VALUES ($1, $2) ON CONFLICT (budget_id, name) DO UPDATE SET name = EXCLUDED.name RETURNING id`,
    [B, text],
  );
  const t = await pool.query<{ id: string }>(
    `INSERT INTO transactions (budget_id, account_id, date, amount, payee_id, cleared, approved, repeat, deleted,
       import_id, import_payee_name, import_payee_name_original)
     VALUES ($1,$2,$3,$4,$5,'cleared',false,'never',false,$6,$7,$7) RETURNING id`,
    [B, account, date, amount, p.rows[0].id, `slqx:${++seq}`, text],
  );
  const id = t.rows[0].id;
  await pool.query(
    `INSERT INTO connection_transactions (transaction_id, budget_id, provider, external_transaction_id, last_synced_payload, blocked, raw_payload, bank_text)
     VALUES ($1,$2,'slqx',$3,$4,false,$5,$6)`,
    [id, B, `x-${seq}`, JSON.stringify({ date, amount, memo: '', payee: text }), JSON.stringify({ description: text }), text],
  );
  await fillBankColumns(pool, [id]);
  return id;
}

interface TxnRow {
  account_id: string;
  amount: string;
  payee_id: string | null;
  category_id: string | null;
  transfer_account_id: string | null;
  transfer_transaction_id: string | null;
  reconciliation_transfer: boolean;
  deleted: boolean;
  cleared: 'cleared' | 'uncleared' | 'reconciled';
}

const txn = async (id: string): Promise<TxnRow> =>
  (
    await pool.query<TxnRow>(
      `SELECT account_id, amount::text AS amount, payee_id, category_id, transfer_account_id, transfer_transaction_id,
              reconciliation_transfer, deleted, cleared
         FROM transactions WHERE id = $1`,
      [id],
    )
  ).rows[0]!;

/** Create the other side of a synced source row; returns the reconciliation mirror id. */
async function createRecon(sourceAccount: string, targetAccount: string, amount: number, date: string, text: string): Promise<{ source: string; recon: string }> {
  const source = await synced(sourceAccount, amount, date, text);
  const payeeId = (await txn(source)).payee_id!;
  const res = await op('budget_transfers_create_peers', {
    budget_id: B,
    payee_id: payeeId,
    account_id: targetAccount,
    transaction_ids: [source],
  });
  expect(res.status, JSON.stringify(res.json)).toBe(200);
  const recon = (
    await pool.query<{ id: string }>(
      'SELECT id FROM transactions WHERE budget_id = $1 AND account_id = $2 AND reconciliation_transfer = true',
      [B, targetAccount],
    )
  ).rows[0]!.id;
  return { source, recon };
}

describe.skipIf(!dbReady)('potential duplicates (budget-slqx)', () => {
  beforeAll(async () => {
    await pool.query(`INSERT INTO users (id, google_sub, email, role, status) VALUES ($1,$2,$3,'user','active')`, [user.id, user.id, user.email]);
    await pool.query('INSERT INTO budgets (id, name, owner_user_id) VALUES ($1,$2,$3)', [B, 'slqx', user.id]);
    await pool.query(
      `INSERT INTO accounts (id, budget_id, name, type, account_group) VALUES
       ($1,$3,'Checking','checking','CASH'),($2,$3,'Card','creditCard','CREDIT')`,
      [checking, card, B],
    );
  });
  beforeEach(async () => {
    await pool.query('DELETE FROM duplicate_steps WHERE budget_id = $1', [B]);
    await pool.query('DELETE FROM transactions WHERE budget_id = $1', [B]);
    await pool.query('UPDATE accounts SET cleared_balance = 0, uncleared_balance = 0 WHERE budget_id = $1', [B]);
  });
  afterAll(async () => {
    await pool.query('DELETE FROM budgets WHERE id = $1', [B]);
    await pool.query('DELETE FROM users WHERE id = $1', [user.id]);
  });

  test('lists a reconciliation transfer next to a real imported row in the same account within the window', async () => {
    const { recon } = await createRecon(checking, card, -120_000, '2026-12-01', 'PIX TRANSFERENCIA YURI');
    const bank = await synced(card, 120_000, '2026-12-02', 'RECEBIDO PIX');
    const res = await op('budget_duplicates_list', { budget_id: B });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(res.json).toHaveLength(1);
    expect(res.json[0]).toMatchObject({
      reconciliation: { transaction_id: recon, date: '2026-12-01', amount: 120_000, bank_text: null },
      bank: { transaction_id: bank, date: '2026-12-02', amount: 120_000, bank_text: 'RECEBIDO PIX' },
      days_apart: 1,
      other_account_id: checking,
      other_account_name: 'Checking',
    });
  });

  test('does not list a row in another account or outside the transfer window', async () => {
    const { recon } = await createRecon(checking, card, -120_000, '2026-12-01', 'PIX TRANSFERENCIA YURI');
    // Other account, same amount and date.
    await synced(checking, 120_000, '2026-12-02', 'RECEBIDO PIX');
    // Same account, outside the matcher window (4 days apart > 3).
    await synced(card, 120_000, '2026-12-06', 'RECEBIDO PIX TARDE');
    const res = await op('budget_duplicates_list', { budget_id: B });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(res.json).toEqual([]);
    expect((await txn(recon)).reconciliation_transfer).toBe(true);
  });

  test('keep swaps the link to the bank row and deletes the created row; undo restores both', async () => {
    const { source, recon } = await createRecon(checking, card, -120_000, '2026-12-01', 'PIX TRANSFERENCIA YURI');
    const bank = await synced(card, 120_000, '2026-12-02', 'RECEBIDO PIX');
    // With the time of each link: it tells which step made it (budget-tgbh).
    const linkRecords = async () => (await pool.query('SELECT *, created_at::text AS made FROM transfer_links WHERE transaction_id = ANY($1) ORDER BY transaction_id', [[source, recon, bank]])).rows;
    const before = await linkRecords();
    expect(before).toHaveLength(2);
    const res = await op('budget_duplicates_keep_bank_row', {
      budget_id: B,
      reconciliation_id: recon,
      bank_transaction_id: bank,
    });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(typeof res.json.step_id).toBe('string');

    expect(await txn(recon)).toMatchObject({ deleted: true, transfer_transaction_id: null });
    const kept = await txn(bank);
    expect(kept).toMatchObject({
      account_id: card,
      transfer_account_id: checking,
      transfer_transaction_id: source,
      deleted: false,
    });
    expect(kept.payee_id).not.toBeNull();
    expect((await txn(source)).transfer_transaction_id).toBe(bank);
    expect((await pool.query<{ amount: string }>('SELECT cleared_balance::text AS amount FROM accounts WHERE id = $1', [card])).rows[0]!.amount).toBe('0');
    expect((await op('budget_duplicates_list', { budget_id: B })).json).toEqual([]);

    const undo = await op('budget_duplicates_undo', { budget_id: B, step_id: res.json.step_id });
    expect(undo.status, JSON.stringify(undo.json)).toBe(200);
    expect(undo.json).toEqual({ undone: true });
    expect(await txn(recon)).toMatchObject({
      deleted: false,
      transfer_account_id: checking,
      transfer_transaction_id: source,
    });
    expect(await txn(bank)).toMatchObject({
      transfer_account_id: null,
      transfer_transaction_id: null,
    });
    expect((await txn(source)).transfer_transaction_id).toBe(recon);
    expect(await linkRecords()).toEqual(before);
    expect((await pool.query<{ amount: string }>('SELECT cleared_balance::text AS amount FROM accounts WHERE id = $1', [card])).rows[0]!.amount).toBe('120000');
    expect((await op('budget_duplicates_list', { budget_id: B })).json).toHaveLength(1);
  });

  test('dismiss hides the pair and undo brings it back; undoing twice is false', async () => {
    const { recon } = await createRecon(checking, card, -120_000, '2026-12-01', 'PIX TRANSFERENCIA YURI');
    const bank = await synced(card, 120_000, '2026-12-02', 'RECEBIDO PIX');
    const res = await op('budget_duplicates_dismiss', {
      budget_id: B,
      reconciliation_id: recon,
      bank_transaction_id: bank,
    });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect((await op('budget_duplicates_list', { budget_id: B })).json).toEqual([]);
    expect((await txn(recon)).deleted).toBe(false);

    const undo = await op('budget_duplicates_undo', { budget_id: B, step_id: res.json.step_id });
    expect(undo.status, JSON.stringify(undo.json)).toBe(200);
    expect(undo.json).toEqual({ undone: true });
    expect((await op('budget_duplicates_list', { budget_id: B })).json).toHaveLength(1);
    expect((await op('budget_duplicates_undo', { budget_id: B, step_id: res.json.step_id })).json).toEqual({ undone: false });
  });
});
