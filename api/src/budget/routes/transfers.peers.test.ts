/**
 * Transfers grouped by payee and reconciliation transfers (budget-8l4p): the
 * payee cards read, the explicit "create the other side" step (flagged rows,
 * one undoable assignment), and its refusals. DB-gated.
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
import { transferOverview } from '../domain/transfer-links';
import { newId } from '@shared/id';

const user: IdentityUser = { id: newId(), email: '8l4p-peers@syscd.local', googleSub: null, role: 'user', status: 'active' };
const app = new Hono();
app.onError(httpOnError);
app.use('*', (c, next) => {
  c.set('user', user);
  return next();
});
app.route('/', budget);
const op = makeOpCaller(app, contracts);

const B = newId();
const nubank = newId();
const nubank2 = newId();
const empresa = newId();
const itau = newId();
const conn1 = newId();
const conn2 = newId();
let seq = 0;
const SAME_PERSON = { category: 'Same person transfer', operationType: 'PIX' };

/** A synced bank row with strong transfer evidence and no counterpart. */
async function synced(
  account: string,
  amount: number,
  date: string,
  text: string,
  raw: Record<string, unknown> = {},
): Promise<string> {
  const p = await pool.query<{ id: string }>(
    `INSERT INTO payees (budget_id, name) VALUES ($1, $2) ON CONFLICT (budget_id, name) DO UPDATE SET name = EXCLUDED.name RETURNING id`,
    [B, text],
  );
  const t = await pool.query<{ id: string }>(
    `INSERT INTO transactions (budget_id, account_id, date, amount, payee_id, cleared, approved, repeat, deleted,
       import_id, import_payee_name, import_payee_name_original)
     VALUES ($1,$2,$3,$4,$5,'cleared',false,'never',false,$6,$7,$7) RETURNING id`,
    [B, account, date, amount, p.rows[0].id, `8l4p:${++seq}`, text],
  );
  const id = t.rows[0].id;
  await pool.query(
    `INSERT INTO connection_transactions (transaction_id, budget_id, provider, external_transaction_id, last_synced_payload, blocked, raw_payload, bank_text)
     VALUES ($1,$2,'8l4p',$3,$4,false,$5,$6)`,
    [id, B, `x-${seq}`, JSON.stringify({ date, amount, memo: '', payee: text }), JSON.stringify({ description: text, ...SAME_PERSON, ...raw }), text],
  );
  await fillBankColumns(pool, [id]);
  return id;
}

const txn = async (id: string) =>
  (
    await pool.query<{
      account_id: string;
      amount: string;
      payee_id: string | null;
      category_id: string | null;
      transfer_account_id: string | null;
      transfer_transaction_id: string | null;
      reconciliation_transfer: boolean;
      deleted: boolean;
    }>(
      `SELECT account_id, amount::text AS amount, payee_id, category_id, transfer_account_id, transfer_transaction_id,
              reconciliation_transfer, deleted
         FROM transactions WHERE id = $1`,
      [id],
    )
  ).rows[0];

describe.skipIf(!dbReady)('transfers by payee and reconciliation transfers (budget-8l4p)', () => {
  beforeAll(async () => {
    await pool.query(`INSERT INTO users (id, google_sub, email, role, status) VALUES ($1,$2,$3,'user','active')`, [user.id, user.id, user.email]);
    await pool.query('INSERT INTO budgets (id, name, owner_user_id) VALUES ($1,$2,$3)', [B, '8l4p', user.id]);
    await pool.query(
      `INSERT INTO connections (id, user_id, provider, external_id, status) VALUES ($1, $3, '8l4p', $4, 'connected'), ($2, $3, '8l4p', $5, 'connected')`,
      [conn1, conn2, user.id, `ext-${conn1}`, `ext-${conn2}`],
    );
    await pool.query(
      `INSERT INTO accounts (id, budget_id, name, type, account_group, connection_id) VALUES
       ($1,$4,'Nubank Conta','checking','CASH',$5),($2,$4,'Empresa','checking','CASH',NULL),($3,$4,'Itau Conta','checking','CASH',$6),
       ($7,$4,'Nubank Reserva','checking','CASH',$5)`,
      [nubank, empresa, itau, B, conn1, conn2, nubank2],
    );
  });
  beforeEach(async () => {
    await pool.query('DELETE FROM transfer_assignments WHERE budget_id = $1', [B]);
    await pool.query('DELETE FROM transactions WHERE budget_id = $1', [B]);
    await pool.query('DELETE FROM payee_renaming_rules WHERE budget_id = $1', [B]);
    await pool.query('UPDATE accounts SET cleared_balance = 0, uncleared_balance = 0 WHERE budget_id = $1', [B]);
  });
  afterAll(async () => {
    await pool.query('DELETE FROM budgets WHERE id = $1', [B]);
    await pool.query('DELETE FROM connections WHERE id = ANY($1)', [[conn1, conn2]]);
    await pool.query('DELETE FROM users WHERE id = $1', [user.id]);
  });

  test('the register separates account and document identity and preserves leading zeros in masked suffixes', async () => {
    const id = await synced(nubank, -120_000, '2026-12-01', 'Example');
    await pool.query(
      `INSERT INTO transaction_other_parties (transaction_id, budget_id, direction, document, document_type, branch, account_number)
       VALUES ($1, $2, 'receiver', '00000000000042', 'cnpj', '0100', '12345')`,
      [id, B],
    );
    const result = await op('budget_transactions_list', { budget_id: B });
    expect(result.status).toBe(200);
    expect(result.json[0]).toMatchObject({
      counterparty_document_suffix: '0042',
      counterparty_account_suffix: '2345',
      counterparty_account_key: expect.any(String),
      counterparty_document_key: expect.any(String),
    });
    expect(result.json[0].counterparty_account_key).not.toBe(result.json[0].counterparty_document_key);
    expect(result.json[0]).not.toHaveProperty('bank_fields');
  });

  test('the payee cards group the waiting transfer-looking rows by payee with counts, total and date range', async () => {
    const text = 'PIX TRANSFERENCIA YURI';
    const a = await synced(nubank, -120_000, '2026-12-01', text);
    const b = await synced(nubank, -45_000, '2026-12-03', text);
    const res = await op('budget_transfer_payees_list', { budget_id: B });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(res.json).toHaveLength(1);
    const card = res.json[0];
    expect(card).toMatchObject({
      payee_name: text,
      answer: null,
      total: -165_000,
      first_date: '2026-12-01',
      last_date: '2026-12-03',
      matched: 0,
      ambiguous: 0,
      unmatched: 2,
    });
    expect(card.rows.map((r: { transaction_id: string }) => r.transaction_id).sort()).toEqual([a, b].sort());
    expect(card.rows[0]).toMatchObject({
      account_name: 'Nubank Conta',
      bank_label: 'Same person transfer',
      candidate_count: 0,
      bank_text: text,
      bank_record: { text, bank: { category: 'Same person transfer', operation_type: 'PIX' }, payer: null, receiver: null },
      bank_fields: { source: 'bank', document: null },
    });
  });

  test('a sure pair counts as matched on both legs', async () => {
    const text = 'PIX TRANSFERENCIA YURI';
    await synced(nubank, -50_000, '2026-12-05', text);
    await synced(empresa, 50_000, '2026-12-05', text);
    const res = await op('budget_transfer_payees_list', { budget_id: B });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(res.json[0]).toMatchObject({ matched: 2, ambiguous: 0, unmatched: 0 });
  });

  test('create the other side: flagged reconciliation mirrors linked and one undoable step; undo deletes them', async () => {
    const text = 'PIX TRANSFERENCIA YURI';
    const a = await synced(nubank, -120_000, '2026-12-01', text);
    const payeeId = (await txn(a)).payee_id!;
    const res = await op('budget_transfers_create_peers', {
      budget_id: B,
      payee_id: payeeId,
      account_id: empresa,
      transaction_ids: [a],
    });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(res.json).toMatchObject({ created: 1 });
    expect(typeof res.json.assignment_id).toBe('string');

    const linked = await txn(a);
    expect(linked.transfer_account_id).toBe(empresa);
    expect(linked.transfer_transaction_id).toEqual(expect.any(String));
    const mirror = await txn(linked.transfer_transaction_id!);
    expect(mirror).toMatchObject({
      account_id: empresa,
      amount: '120000',
      category_id: null,
      transfer_account_id: nubank,
      transfer_transaction_id: a,
      reconciliation_transfer: true,
      deleted: false,
    });
    // The explicit request never writes the payee's standing answer.
    const answer = (await pool.query<{ transfer_rule: string | null; default_category_id: string | null }>(
      'SELECT transfer_rule, default_category_id FROM payees WHERE id = $1',
      [payeeId],
    )).rows[0];
    expect(answer).toEqual({ transfer_rule: null, default_category_id: null });

    const assignments = await op('budget_transfers_assignments_list', { budget_id: B, account_id: empresa });
    expect(assignments.status, JSON.stringify(assignments.json)).toBe(200);
    expect(assignments.json.find((x: { id: string }) => x.id === res.json.assignment_id)).toMatchObject({
      account_id: empresa,
      rows: 1,
      still_linked: 1,
    });

    const undo = await op('budget_transfers_assignment_undo', { budget_id: B, assignment_id: res.json.assignment_id });
    expect(undo.status, JSON.stringify(undo.json)).toBe(200);
    expect(undo.json).toEqual({ unlinked: 1, skipped: 0, rule_removed: false, pairs_left_apart: 0 });
    expect(await txn(a)).toMatchObject({
      payee_id: payeeId,
      category_id: null,
      transfer_account_id: null,
      transfer_transaction_id: null,
    });
    const mirrorsLeft = await pool.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM transactions WHERE account_id = $1 AND NOT deleted',
      [empresa],
    );
    expect(mirrorsLeft.rows[0].n).toBe(0);
  });

  test('refuses a row with a matching side and a row of another payee', async () => {
    const text = 'PIX TRANSFERENCIA YURI';
    const out = await synced(nubank, -300_000, '2026-12-02', text);
    await synced(itau, 300_000, '2026-12-02', 'Transferencia recebida YURI');
    const payeeId = (await txn(out)).payee_id!;

    const matched = await op('budget_transfers_create_peers', {
      budget_id: B,
      payee_id: payeeId,
      account_id: empresa,
      transaction_ids: [out],
    });
    expect(matched.status).toBe(409);
    expect(matched.json.code).toBe('transfer_has_match');

    const other = await synced(nubank, -15_000, '2026-12-04', 'Padaria');
    const wrong = await op('budget_transfers_create_peers', {
      budget_id: B,
      payee_id: payeeId,
      account_id: empresa,
      transaction_ids: [other],
    });
    expect(wrong.status).toBe(400);
    expect(wrong.json.code).toBe('transfer_payee_mismatch');
  });

  test('a row whose only candidate is refused is unmatched and create-peers succeeds', async () => {
    const text = 'PIX mesmo banco 8l4p';
    const out = await synced(nubank, -70_000, '2026-12-10', text);
    const inn = await synced(nubank2, 70_000, '2026-12-10', text);
    const payeeId = (await txn(out)).payee_id as string;

    const overview = await transferOverview(pool, B);
    expect(overview.rows.get(out)?.candidateCount).toBe(1);
    expect(overview.linkable.has(out)).toBe(false);
    expect(overview.linkable.has(inn)).toBe(false);

    const cards = await op('budget_transfer_payees_list', { budget_id: B });
    expect(cards.status, JSON.stringify(cards.json)).toBe(200);
    expect(cards.json).toHaveLength(1);
    expect(cards.json[0]).toMatchObject({ matched: 0, ambiguous: 0, unmatched: 2 });
    expect(cards.json[0].rows[0]).toMatchObject({ candidate_count: 0 });

    const res = await op('budget_transfers_create_peers', {
      budget_id: B,
      payee_id: payeeId,
      account_id: empresa,
      transaction_ids: [out],
    });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(res.json.created).toBe(1);
    const linked = await txn(out);
    expect(linked.transfer_account_id).toBe(empresa);
    const mirror = await txn(linked.transfer_transaction_id as string);
    expect(mirror).toMatchObject({ account_id: empresa, amount: '70000', reconciliation_transfer: true });
  });

  test('an unmatched one-side strong-evidence inflow can create its outflow mirror', async () => {
    const text = 'PIX recebido YURI';
    const inflow = await synced(empresa, 80_000, '2026-12-11', text);
    const payeeId = (await txn(inflow)).payee_id as string;

    const overview = await transferOverview(pool, B);
    expect(overview.rows.get(inflow)?.confidence).toBe('one_side');
    expect(overview.linkable.has(inflow)).toBe(false);

    const cards = await op('budget_transfer_payees_list', { budget_id: B });
    expect(cards.status, JSON.stringify(cards.json)).toBe(200);
    expect(cards.json).toHaveLength(1);
    expect(cards.json[0]).toMatchObject({ matched: 0, ambiguous: 0, unmatched: 1 });
    expect(cards.json[0].rows[0]).toMatchObject({ transaction_id: inflow, candidate_count: 0 });

    const res = await op('budget_transfers_create_peers', {
      budget_id: B,
      payee_id: payeeId,
      account_id: nubank,
      transaction_ids: [inflow],
    });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(res.json.created).toBe(1);
    const linked = await txn(inflow);
    expect(linked.transfer_account_id).toBe(nubank);
    const mirror = await txn(linked.transfer_transaction_id as string);
    expect(mirror).toMatchObject({ account_id: nubank, amount: '-80000', reconciliation_transfer: true });
  });

  test('a payee transfer-answer waiting inflow can create its outflow mirror', async () => {
    const today = new Date().toISOString().slice(0, 10);
    const text = 'Recebido pendente 8l4p';
    const inflow = await synced(empresa, 75_000, today, text, { category: 'Shopping', operationType: 'PIX' });
    const payeeId = (await txn(inflow)).payee_id as string;
    const answer = await op('budget_payees_set_answer', {
      id: payeeId,
      budget_id: B,
      answer: { kind: 'transfer', account_id: null },
    });
    expect(answer.status, JSON.stringify(answer.json)).toBe(200);

    const overview = await transferOverview(pool, B);
    expect(overview.pending.get(inflow)).toBe('waiting');
    expect(overview.linkable.has(inflow)).toBe(false);

    const cards = await op('budget_transfer_payees_list', { budget_id: B });
    expect(cards.status, JSON.stringify(cards.json)).toBe(200);
    expect(cards.json).toHaveLength(1);
    expect(cards.json[0]).toMatchObject({ matched: 0, ambiguous: 0, unmatched: 1 });
    expect(cards.json[0].rows[0]).toMatchObject({ transaction_id: inflow, candidate_count: 0 });

    const res = await op('budget_transfers_create_peers', {
      budget_id: B,
      payee_id: payeeId,
      account_id: nubank,
      transaction_ids: [inflow],
    });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(res.json.created).toBe(1);
    const linked = await txn(inflow);
    expect(linked.transfer_account_id).toBe(nubank);
    const mirror = await txn(linked.transfer_transaction_id as string);
    expect(mirror).toMatchObject({ account_id: nubank, amount: '-75000', reconciliation_transfer: true });
  });
});
