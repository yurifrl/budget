/**
 * Transfers between own accounts through the operations (budget-mit6):
 * suggestions on the register list and the review list, linking a pair (with
 * the payee rule), Undo, "not a transfer", linking to an account with no row
 * (mirror), the payee rule read/save with "apply to past rows", the /bulk
 * import path, budget isolation and idempotent backfill. DB-gated.
 */
import { fillBankColumns } from '../../connections/testing';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Hono } from 'hono';

import { contracts } from '../../catalog';
import { pool, withTransaction } from '../../core/db';
import { dbReady } from '../../core/test-gate';
import { makeOpCaller } from '../../core/test-op';
import { httpOnError } from '../../core/validate';
import type { IdentityUser } from '../../user';
import budget from '..';
import { linkTransfers } from '../domain/transfer-links';
import { newId } from '@shared/id';

const user: IdentityUser = {
  id: newId(),
  email: 'mit6-routes@syscd.local',
  googleSub: null,
  role: 'user',
  status: 'active',
};
const app = new Hono();
app.onError(httpOnError);
app.use('*', (c, next) => {
  c.set('user', user);
  return next();
});
app.route('/', budget);
const op = makeOpCaller(app, contracts);

const B = newId();
const OTHER = newId();
const itau = newId();
const nubank = newId();
const nucard = newId();
const itauSavings = newId();
const itauCard = newId();
const otherAcc = newId();
const groupId = newId();
const categoryId = newId();
let seq = 0;

/** A bank-imported row (untouched unless `edited`), optionally with a Pluggy raw payload. */
async function imported(
  account: string,
  amount: number,
  date: string,
  payee: string,
  opts: { raw?: Record<string, unknown>; edited?: boolean; budget?: string } = {},
): Promise<string> {
  const budgetId = opts.budget ?? B;
  const p = await pool.query<{ id: string }>(
    `INSERT INTO payees (budget_id, name) VALUES ($1, $2)
     ON CONFLICT (budget_id, name) DO UPDATE SET name = EXCLUDED.name RETURNING id`,
    [budgetId, opts.edited ? `${payee} (edited)` : payee],
  );
  const t = await pool.query<{ id: string }>(
    `INSERT INTO transactions (budget_id, account_id, date, amount, payee_id, cleared, approved, repeat, deleted,
       import_id, import_payee_name, import_payee_name_original)
     VALUES ($1,$2,$3,$4,$5,'cleared',false,'never',false,$6,$7,$7) RETURNING id`,
    [budgetId, account, date, amount, p.rows[0].id, `mit6:${++seq}`, payee],
  );
  const id = t.rows[0].id;
  if (opts.raw) {
    await pool.query(
      `INSERT INTO connection_transactions (transaction_id, budget_id, provider, external_transaction_id, last_synced_payload, blocked, raw_payload)
       VALUES ($1,$2,'mit6',$3,'{}',false,$4)`,
      [id, budgetId, `x-${seq}`, JSON.stringify(opts.raw)],
    );
    await fillBankColumns(pool, [id]);
  }
  return id;
}

const reset = async () => {
  await pool.query('DELETE FROM transactions WHERE budget_id = ANY($1)', [[B, OTHER]]);
  await pool.query('UPDATE payees SET transfer_rule = NULL WHERE budget_id = $1', [B]);
  await pool.query('UPDATE accounts SET cleared_balance = 0, uncleared_balance = 0 WHERE budget_id = $1', [B]);
};
const list = async () => {
  const res = await op('budget_transactions_list', { budget_id: B });
  expect(res.status).toBe(200);
  return new Map<string, Record<string, unknown>>(res.json.map((r: { id: string }) => [r.id, r]));
};
const get = async (id: string) =>
  (
    await pool.query(
      `SELECT t.transfer_account_id, t.transfer_transaction_id, t.category_id, t.payee_id, t.deleted, p.name AS payee
       FROM transactions t LEFT JOIN payees p ON p.id = t.payee_id WHERE t.id = $1`,
      [id],
    )
  ).rows[0];
const runLinker = () => withTransaction(pool, (c) => linkTransfers(c, B));
const today = new Date().toISOString().slice(0, 10);
const SAME_PERSON = { category: 'Same person transfer', operationType: 'PIX' };

describe.skipIf(!dbReady)('transfers between own accounts (operations)', () => {
  beforeAll(async () => {
    await pool.query(`INSERT INTO users (id, google_sub, email, role, status) VALUES ($1,$2,$3,'user','active')`, [user.id, user.id, user.email]);
    await pool.query('INSERT INTO budgets (id, name, owner_user_id) VALUES ($1,$2,$3),($4,$5,$3)', [B, 'mit6', user.id, OTHER, 'mit6-other']);
    await pool.query(
      `INSERT INTO accounts (id, budget_id, name, type, account_group) VALUES
       ($1,$5,'Itau Conta','checking','CASH'),($2,$5,'Nubank Conta','checking','CASH'),
       ($3,$5,'Nubank Cartao','creditCard','CREDIT'),($4,$6,'Other Budget Conta','checking','CASH'),
       ($7,$5,'Itau Poupanca','savings','CASH'),($8,$5,'Itau Cartao','creditCard','CREDIT')`,
      [itau, nubank, nucard, otherAcc, B, OTHER, itauSavings, itauCard],
    );
    await pool.query('INSERT INTO category_groups (id, budget_id, name) VALUES ($1,$2,$3)', [groupId, B, 'G']);
    await pool.query('INSERT INTO categories (id, budget_id, group_id, name) VALUES ($1,$2,$3,$4)', [categoryId, B, groupId, 'Gifts']);
  });
  afterAll(async () => {
    await pool.query('DELETE FROM budgets WHERE id = ANY($1)', [[B, OTHER]]);
    await pool.query('DELETE FROM users WHERE id = $1', [user.id]);
  });

  test('backfill links a unique cash-to-cash pair once (idempotent), and never across budgets', async () => {
    await reset();
    const a = await imported(itau, -3_000_000, '2026-11-03', 'Pix enviado Yuri freire lima');
    const b = await imported(nubank, 3_000_000, '2026-11-03', 'Transferência Recebida|YURI FREIRE LIMA');
    await imported(otherAcc, 3_000_000, '2026-11-03', 'Transferência Recebida', { budget: OTHER });
    // Two candidates for `a` in B? No: the other budget's row never counts.
    expect(await runLinker()).toBe(1);
    expect(await get(a)).toMatchObject({ transfer_transaction_id: b, payee: 'Transfer : Nubank Conta' });
    const before = await pool.query('SELECT * FROM transactions WHERE budget_id = $1 ORDER BY id', [B]);
    expect(await runLinker()).toBe(0);
    const after = await pool.query('SELECT * FROM transactions WHERE budget_id = $1 ORDER BY id', [B]);
    expect(after.rows).toEqual(before.rows);
    const rows = await list();
    expect(rows.get(a)!.transfer_link_method).toBe('auto');
  });

  test('a manual mark whose releasing row is deleted no longer holds the pair back (budget-8l4p)', async () => {
    await reset();
    const a = await imported(itau, -3_100_000, '2026-11-05', 'Pix enviado Yuri freire lima');
    const b = await imported(nubank, 3_100_000, '2026-11-05', 'Transferência Recebida|YURI FREIRE LIMA');
    // The row that released `a` is gone: the "manual" mark is stale.
    await pool.query(
      `INSERT INTO transfer_marks (transaction_id, budget_id, state, released) VALUES ($1, $2, 'manual', $3::jsonb)`,
      [a, B, JSON.stringify({ by: newId() })],
    );
    expect(await runLinker()).toBe(1);
    expect(await get(a)).toMatchObject({ transfer_transaction_id: b });
  });

  test('an edited row is only suggested: register summary on both rows, review list with why', async () => {
    await reset();
    const a = await imported(itau, -350_000, '2026-10-24', 'Pix enviado', { edited: true, raw: SAME_PERSON });
    const b = await imported(nubank, 350_000, '2026-10-24', 'Transferência Recebida', { raw: SAME_PERSON });
    expect(await runLinker()).toBe(0);
    const rows = await list();
    expect(rows.get(a)!.transfer_suggestion).toEqual({ confidence: 'sure', candidate_count: 1, counterpart_id: b });
    expect(rows.get(b)!.transfer_suggestion).toEqual({ confidence: 'sure', candidate_count: 1, counterpart_id: a });
    const res = await op('budget_transfer_suggestions_list', { budget_id: B, account_id: nubank });
    expect(res.status).toBe(200);
    expect(res.json).toHaveLength(1);
    expect(res.json[0]).toMatchObject({
      id: a,
      confidence: 'sure',
      basis: 'unique',
      leg: { transaction_id: a, account_name: 'Itau Conta', bank_label: 'Same person transfer', untouched: false },
      candidates: [{ transaction_id: b, account_name: 'Nubank Conta', days_apart: 0, amount: 350_000 }],
    });
  });

  test('link a pair with "always treat as transfer", then Undo restores both rows', async () => {
    await reset();
    const a = await imported(itau, -120_000, '2026-10-21', 'Pix enviado Ana', { edited: true });
    const b = await imported(nubank, 120_000, '2026-10-21', 'Recebido Ana');
    await pool.query('UPDATE transactions SET category_id = $2 WHERE id = $1', [a, categoryId]);
    const before = await get(a);
    const res = await op('budget_transfers_link', { budget_id: B, links: [{ transaction_id: a, counterpart_id: b }], remember_payee: true });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(res.json.linked.sort()).toEqual([a, b].sort());
    expect(res.json.rules_created).toBe(1);
    expect(await get(a)).toMatchObject({ transfer_transaction_id: b, category_id: null, payee: 'Transfer : Nubank Conta' });
    const payees = await op('budget_payees_list', { budget_id: B });
    expect(payees.json.find((p: { id: string }) => p.id === before.payee_id).answer).toEqual({ kind: 'transfer', account_id: null });
    expect((await list()).get(b)!.transfer_link_method).toBe('user');
    // Linking the same row again is a conflict.
    expect((await op('budget_transfers_link', { budget_id: B, links: [{ transaction_id: a, counterpart_id: b }] })).status).toBe(409);

    const undo = await op('budget_transfers_unlink', { budget_id: B, transaction_ids: res.json.linked });
    expect(undo.json).toEqual({ unlinked: 1 });
    expect(await get(a)).toMatchObject({ transfer_transaction_id: null, category_id: categoryId, payee_id: before.payee_id });
    // Undone links are never auto-linked again (even though the rule exists, they stay suggestions).
    await pool.query('UPDATE transactions SET category_id = NULL WHERE id = $1', [a]);
    expect(await runLinker()).toBe(0);
    expect((await list()).get(a)!.transfer_suggestion).toMatchObject({ confidence: 'sure', counterpart_id: b });
  });

  test('"not a transfer" hides a row for good; clearing the decision brings it back', async () => {
    await reset();
    const a = await imported(itau, -55_000, '2026-10-10', 'Pix', { edited: true });
    await imported(nubank, 55_000, '2026-10-10', 'Recebido');
    const res = await op('budget_transfers_mark', { budget_id: B, transaction_ids: [a], state: 'dismissed' });
    expect(res.json).toEqual({ updated: 1 });
    expect((await list()).get(a)!.transfer_suggestion).toBeNull();
    expect((await op('budget_transfer_suggestions_list', { budget_id: B })).json).toEqual([]);
    expect(await runLinker()).toBe(0);
    await op('budget_transfers_mark', { budget_id: B, transaction_ids: [a], state: null });
    expect((await list()).get(a)!.transfer_suggestion).not.toBeNull();
  });

  test('"outside the budget" is not a decision any more: the mark is refused, an old one is ignored (budget-dt00)', async () => {
    await reset();
    const a = await imported(itau, -56_000, '2026-10-10', 'Pix', { edited: true });
    await imported(nubank, 56_000, '2026-10-10', 'Recebido');
    const res = await op('budget_transfers_mark', { budget_id: B, transaction_ids: [a], state: 'outside' });
    expect(res.status).toBe(400);
    expect(res.json.code).toBe('invalid_input');
    expect(res.json.error).toContain('outside');
    expect((await pool.query('SELECT count(*)::int AS n FROM transfer_marks WHERE transaction_id = $1', [a])).rows[0].n).toBe(0);

    // A mark written before the change stays in the table, untouched, and no
    // reader treats it as a state: the row is an ordinary one (no pending
    // state), offered as a transfer like any row whose link was undone.
    await pool.query(`INSERT INTO transfer_marks (transaction_id, budget_id, state) VALUES ($1, $2, 'outside')`, [a, B]);
    expect(await runLinker()).toBe(0);
    const row = (await list()).get(a)!;
    expect(row.transfer_pending).toBeNull();
    expect(row.transfer_suggestion).toMatchObject({ confidence: 'sure', candidate_count: 1 });
    expect((await pool.query('SELECT state FROM transfer_marks WHERE transaction_id = $1', [a])).rows).toEqual([{ state: 'outside' }]);
  });

  test('an old "outside" mark changes no balance: list and accounts read the same with and without it (budget-dt00)', async () => {
    await reset();
    // Untouched bank rows, so the matcher could link them on its own if it
    // ignored the person's old answer: it must not.
    const out = await imported(itau, -77_000, '2026-10-11', 'Pix enviado Ana');
    await imported(nubank, 77_000, '2026-10-11', 'Pix recebido Ana');
    const lone = await imported(itau, -12_300, '2026-10-12', 'Padaria');
    const into = await imported(nubank, 45_600, '2026-10-13', 'Reembolso');
    const categorized = await imported(itau, -9_900, '2026-10-14', 'Mercado');
    await pool.query('UPDATE transactions SET category_id = $2 WHERE id = $1', [categorized, categoryId]);
    await pool.query(
      `UPDATE accounts a SET cleared_balance = COALESCE((SELECT sum(amount) FROM transactions t WHERE t.account_id = a.id AND NOT t.deleted), 0)
       WHERE a.budget_id = $1`,
      [B],
    );
    const snapshot = async () => {
      const txns = await op('budget_transactions_list', { budget_id: B });
      const accounts = await op('budget_accounts_list', { budget_id: B });
      expect(txns.status).toBe(200);
      expect(accounts.status).toBe(200);
      const byId = (rows: { id: string }[]) => [...rows].sort((x, y) => x.id.localeCompare(y.id));
      return { txns: byId(txns.json), accounts: byId(accounts.json) };
    };
    await pool.query(`INSERT INTO transfer_marks (transaction_id, budget_id, state) VALUES ($1,$4,'outside'),($2,$4,'outside'),($3,$4,'outside')`, [out, lone, into, B]);
    expect(await runLinker()).toBe(0);
    const marked = await snapshot();
    await pool.query('DELETE FROM transfer_marks WHERE transaction_id = ANY($1)', [[out, lone, into]]);
    const unmarked = await snapshot();
    // Without the mark the untouched pair is linked by the next sync (any
    // ordinary pair is); read now, before that, every figure is the same.
    expect(marked.accounts).toEqual(unmarked.accounts);
    const figures = (rows: Record<string, unknown>[]) =>
      rows.map((r) => ({ id: r.id, amount: r.amount, category_id: r.category_id, transfer_account_id: r.transfer_account_id, transfer_pending: r.transfer_pending }));
    expect(figures(marked.txns)).toEqual(figures(unmarked.txns));
    for (const id of [out, lone, into]) expect(marked.txns.find((r: { id: string }) => r.id === id)).toMatchObject({ transfer_pending: null });
    // The accounts equality above is trivially true (balances are stored), so pin
    // the figure the client's Ready to Assign takes from this list (R4): the sum of
    // the uncategorized rows that are neither a linked transfer nor waiting. By
    // hand: -77000 + 77000 - 12300 + 45600 = 33300 (the categorized -9900 is out).
    // A marked row read as pending, as a transfer, or dropped from the list would
    // move it.
    const readyToAssignFeed = (rows: Record<string, unknown>[]) =>
      rows
        .filter((r) => r.category_id == null && r.transfer_account_id == null && r.transfer_pending !== 'waiting')
        .reduce((sum, r) => sum + (r.amount as number), 0);
    expect(readyToAssignFeed(marked.txns)).toBe(33_300);
    expect(readyToAssignFeed(unmarked.txns)).toBe(33_300);
  });

  test('a row read as manual (an old "outside" mark) keeps its group for the person: the real linker links nothing there (budget-dt00)', async () => {
    await reset();
    const PIX = { category: 'Transfer - PIX', operationType: 'PIX' };
    const o = await imported(itau, -700_000, '2026-10-03', 'Pix enviado', { raw: PIX });
    const x = await imported(itau, -700_000, '2026-10-04', 'Pix enviado', { raw: PIX });
    const i1 = await imported(nubank, 700_000, '2026-10-03', 'Pix recebido', { raw: PIX });
    const i2 = await imported(nubank, 700_000, '2026-10-04', 'Pix recebido', { raw: PIX });
    await pool.query(`INSERT INTO transfer_marks (transaction_id, budget_id, state) VALUES ($1, $2, 'outside')`, [x, B]);
    expect(await runLinker()).toBe(0);
    for (const id of [o, x, i1, i2]) expect(await get(id)).toMatchObject({ transfer_transaction_id: null });
    const sugg = await op('budget_transfer_suggestions_list', { budget_id: B });
    expect(sugg.status).toBe(200);
    expect(sugg.json.map((s: { id: string; basis: string; candidates: { transaction_id: string }[] }) => [s.id, s.basis, s.candidates.map((c) => c.transaction_id)]).sort()).toEqual(
      [
        [o, 'ordinal', [i1]],
        [x, 'ordinal', [i2]],
      ].sort(),
    );

    // Control: the same four rows without the mark pair in date order on their own.
    await pool.query('DELETE FROM transfer_marks WHERE transaction_id = $1', [x]);
    expect(await runLinker()).toBe(2);
    expect(await get(o)).toMatchObject({ transfer_transaction_id: i1 });
    expect(await get(x)).toMatchObject({ transfer_transaction_id: i2 });
  });

  test('link to an account with no matching row creates the other leg; Undo deletes it and its balance', async () => {
    await reset();
    const a = await imported(itau, -800_000, '2026-10-18', 'TED Yuri F Lima', { raw: SAME_PERSON });
    expect((await list()).get(a)!.transfer_suggestion).toEqual({ confidence: 'one_side', candidate_count: 0, counterpart_id: null });
    const res = await op('budget_transfers_link', { budget_id: B, links: [{ transaction_id: a, account_id: nucard }] });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    const mirrorId = res.json.linked.find((id: string) => id !== a);
    const bal = async () =>
      (await pool.query('SELECT cleared_balance::int + uncleared_balance::int AS b FROM accounts WHERE id = $1', [nucard])).rows[0].b;
    expect(await bal()).toBe(800_000);
    expect(await get(mirrorId)).toMatchObject({ transfer_transaction_id: a, deleted: false });
    await op('budget_transfers_unlink', { budget_id: B, transaction_ids: [a] });
    expect(await get(mirrorId)).toMatchObject({ deleted: true });
    expect(await bal()).toBe(0);
    expect(await get(a)).toMatchObject({ transfer_transaction_id: null, payee: 'TED Yuri F Lima' });
  });

  test('link validation: amounts must mirror, ids must be in the budget', async () => {
    await reset();
    const a = await imported(itau, -10_000, '2026-10-01', 'X');
    const b = await imported(nubank, 20_000, '2026-10-01', 'Y');
    const c = await imported(otherAcc, 10_000, '2026-10-01', 'Z', { budget: OTHER });
    expect((await op('budget_transfers_link', { budget_id: B, links: [{ transaction_id: a, counterpart_id: b }] })).status).toBe(400);
    expect((await op('budget_transfers_link', { budget_id: B, links: [{ transaction_id: a, counterpart_id: c }] })).status).toBe(404);
    expect((await op('budget_transfers_link', { budget_id: B, links: [{ transaction_id: a }] })).status).toBe(400);
  });

  test('a transfer answer pairs the payee\'s waiting rows at once; a new row waits for its other side; clearing keeps the pair', async () => {
    await reset();
    const old = await imported(itau, -40_000, '2026-09-01', 'Pix enviado Bia', { edited: false });
    const oldIn = await imported(nucard, 40_000, '2026-09-02', 'Pagamento recebido', { edited: true });
    const payee = (await get(old)).payee_id as string;
    expect((await get(old)).transfer_transaction_id).toBeNull();
    const saved = await op('budget_payees_set_answer', { id: payee, budget_id: B, answer: { kind: 'transfer', account_id: null } });
    expect(saved.status, JSON.stringify(saved.json)).toBe(200);
    expect(saved.json).toMatchObject({ answer: { kind: 'transfer', account_id: null }, filled: 1, reopened: 0 });
    expect((await get(old)).transfer_transaction_id).toBe(oldIn);

    // A row imported after the answer waits: no category asked.
    const fresh = await imported(itau, -40_000, today, 'Pix enviado Bia');
    expect((await list()).get(fresh)!.transfer_pending).toBe('waiting');
    // Its other side arrives (bulk import path runs the linker).
    const bulk = await op('budget_transactions_bulk_import', {
      budget_id: B,
      account_id: nubank,
      txns: [{ date: today, payee: 'Recebido', memo: '', outflow: 0, inflow: 40_000, category_id: null }],
    });
    expect(bulk.status).toBe(201);
    expect((await get(fresh)).transfer_account_id).toBe(nubank);
    expect((await list()).get(fresh)!.transfer_link_method).toBe('rule');

    // Clearing the answer keeps the pair it made (budget-kgyk); a category contradicts it and takes it apart.
    const cleared = await op('budget_payees_set_answer', { id: payee, budget_id: B, answer: null });
    expect(cleared.json).toMatchObject({ answer: null, filled: 0, reopened: 0 });
    expect((await get(old)).transfer_transaction_id).toBe(oldIn);
    const payees = await op('budget_payees_list', { budget_id: B });
    expect(payees.json.find((p: { id: string }) => p.id === payee).answer).toBeNull();
    const changed = await op('budget_payees_set_answer', { id: payee, budget_id: B, answer: { kind: 'category', category_id: categoryId } });
    expect(changed.json).toMatchObject({ filled: 1, reopened: 0 });
    expect(await get(old)).toMatchObject({ transfer_transaction_id: null, category_id: categoryId });
  });

  test('a row the person re-linked by hand is theirs: changing the answer leaves it linked', async () => {
    await reset();
    const out = await imported(itau, -45_000, '2026-09-10', 'Pix enviado Caio', { edited: false });
    const first = await imported(nucard, 45_000, '2026-09-10', 'Pagamento recebido', { edited: true });
    const payee = (await get(out)).payee_id as string;
    const set = await op('budget_payees_set_answer', { id: payee, budget_id: B, answer: { kind: 'transfer', account_id: null } });
    expect(set.json).toMatchObject({ filled: 1 });
    expect((await get(out)).transfer_transaction_id).toBe(first);

    // The person moves the link to another row by hand.
    expect((await op('budget_transfers_unlink', { budget_id: B, transaction_ids: [out] })).status).toBe(200);
    const mine = await imported(nubank, 45_000, '2026-09-11', 'TED recebido', { edited: true });
    expect((await op('budget_transfers_link', { budget_id: B, links: [{ transaction_id: out, counterpart_id: mine }] })).status).toBe(200);

    // Clearing the answer takes no link apart: the hand-made one stays.
    const cleared = await op('budget_payees_set_answer', { id: payee, budget_id: B, answer: null });
    expect(cleared.json).toMatchObject({ reopened: 0 });
    expect((await get(out)).transfer_transaction_id).toBe(mine);
    // Setting it again fills nothing and never counts the hand-made link as the answer's.
    const again = await op('budget_payees_set_answer', { id: payee, budget_id: B, answer: { kind: 'transfer', account_id: null } });
    expect(again.json).toMatchObject({ filled: 0, reopened: 0 });
    expect(again.json.skipped.find((x: { reason: string }) => x.reason === 'already_answered')).toBeUndefined();
    expect((await get(out)).transfer_transaction_id).toBe(mine);
    // And taking the new answer back leaves it alone too.
    expect((await op('budget_payees_set_answer', { id: payee, budget_id: B, answer: null })).json).toMatchObject({ reopened: 0 });
    expect((await get(out)).transfer_transaction_id).toBe(mine);
  });

  test('setting an answer takes the budget import lock: while a bank sync holds it, the answer is a 409 bank_sync_running', async () => {
    await reset();
    const out = await imported(itau, -12_000, '2026-09-12', 'Pix enviado Duda');
    const payee = (await get(out)).payee_id as string;
    const sync = await pool.connect();
    try {
      await sync.query('BEGIN');
      // What a bank sync takes before it writes the budget's rows.
      await sync.query("SELECT pg_advisory_xact_lock_shared(hashtextextended('budget-import-writes:' || $1::text, 0))", [B]);
      const res = await op('budget_payees_set_answer', { id: payee, budget_id: B, answer: { kind: 'transfer', account_id: null } });
      expect(res.status).toBe(409);
      expect(res.json.code).toBe('bank_sync_running');
    } finally {
      await sync.query('ROLLBACK');
      sync.release();
    }
    // Once the sync is done the same request goes through.
    const after = await op('budget_payees_set_answer', { id: payee, budget_id: B, answer: null });
    expect(after.status, JSON.stringify(after.json)).toBe(200);
  }, 20_000);

  test('a transfer answer leaves a manual-held pair alone', async () => {
    await reset();
    const out = await imported(itau, -43_000, '2026-09-14', 'Pix enviado Manual');
    const inn = await imported(nucard, 43_000, '2026-09-14', 'Pagamento recebido');
    await pool.query(`INSERT INTO transfer_marks (transaction_id, budget_id, state) VALUES ($1, $2, 'manual')`, [out, B]);
    const payee = (await get(out)).payee_id as string;
    expect((await list()).get(out)!.transfer_suggestion).toMatchObject({ confidence: 'sure', counterpart_id: inn });

    const res = await op('budget_payees_set_answer', { id: payee, budget_id: B, answer: { kind: 'transfer', account_id: null } });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(res.json).toMatchObject({ filled: 0 });
    expect((await get(out)).transfer_transaction_id).toBeNull();
    expect((await get(inn)).transfer_transaction_id).toBeNull();
  });

  test('a transfer answer never links a pair the account rules refuse', async () => {
    await reset();
    await pool.query('UPDATE accounts SET institution = $2 WHERE id = $1', [itau, 'itau']);
    await pool.query('UPDATE accounts SET institution = $2 WHERE id = $1', [nucard, 'Nubank']);
    try {
      const out = await imported(itau, -67_000, '2026-09-15', 'PIX TRANSF Recusa');
      const inn = await imported(nucard, 67_000, '2026-09-15', 'Pagamento recebido');
      const payee = (await get(out)).payee_id as string;
      const res = await op('budget_payees_set_answer', { id: payee, budget_id: B, answer: { kind: 'transfer', account_id: null } });
      expect(res.status, JSON.stringify(res.json)).toBe(200);
      expect(res.json).toMatchObject({ filled: 0 });
      expect((await get(out)).transfer_transaction_id).toBeNull();
      expect((await get(inn)).transfer_transaction_id).toBeNull();
    } finally {
      await pool.query('UPDATE accounts SET institution = NULL WHERE id = ANY($1)', [[itau, nucard]]);
    }
  });

  test('a transfer answer leaves a row the person answered "not a transfer" alone', async () => {
    await reset();
    const out = await imported(itau, -68_000, '2026-09-16', 'Pix enviado Respondido');
    const inn = await imported(nucard, 68_000, '2026-09-16', 'Pagamento recebido');
    await pool.query(
      `INSERT INTO categorize_transfer_refusals (transaction_id, budget_id, transfer_account_id, user_id)
       VALUES ($1, $2, $3, $4)`,
      [out, B, nucard, user.id],
    );
    const payee = (await get(out)).payee_id as string;
    const res = await op('budget_payees_set_answer', { id: payee, budget_id: B, answer: { kind: 'transfer', account_id: null } });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(res.json).toMatchObject({ filled: 0 });
    expect((await get(out)).transfer_transaction_id).toBeNull();
    expect((await get(inn)).transfer_transaction_id).toBeNull();
  });

  test('a row edited while the answer waits on its lock is left alone (re-check under lock)', async () => {
    await reset();
    const out = await imported(itau, -55_000, '2026-09-20', 'Pix enviado Espera');
    const inn = await imported(nucard, 55_000, '2026-09-20', 'Pagamento recebido');
    const payee = (await get(out)).payee_id as string;
    const blocker = await pool.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query('SELECT id FROM transactions WHERE id = $1 FOR UPDATE', [out]);
      const request = op('budget_payees_set_answer', { id: payee, budget_id: B, answer: { kind: 'transfer', account_id: null } });
      let waiting = false;
      for (let n = 0; n < 100; n++) {
        const row = await pool.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM pg_stat_activity
            WHERE datname = current_database() AND pid <> pg_backend_pid()
              AND wait_event_type = 'Lock'
              AND query ILIKE '%select id, category_id, payee_id%'`,
        );
        if ((row.rows[0]?.n ?? 0) > 0) {
          waiting = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(waiting).toBe(true);
      await blocker.query('UPDATE transactions SET category_id = $1 WHERE id = $2', [categoryId, out]);
      await blocker.query('COMMIT');
      const res = await request;
      expect(res.status, JSON.stringify(res.json)).toBe(200);
      expect(res.json).toMatchObject({ filled: 0 });
      expect(await get(out)).toMatchObject({ category_id: categoryId, transfer_transaction_id: null });
      expect((await get(inn)).transfer_transaction_id).toBeNull();
    } finally {
      await blocker.query('ROLLBACK').catch(() => {});
      blocker.release();
    }
  }, 20_000);

  test('account rules by bank (budget-zkts): the chain links right; a rule-breaking manual link warns', async () => {
    await reset();
    const setBanks = (labels: [string, string | null][]) =>
      Promise.all(labels.map(([id, label]) => pool.query('UPDATE accounts SET institution = $2 WHERE id = $1', [id, label])));
    await setBanks([
      [itau, 'itau'],
      [nubank, 'Nu Pagamentos S.A.'],
      [nucard, 'Nubank'],
    ]);
    try {
      const itauOut = await imported(itau, -100_000, '2026-10-12', 'PIX TRANSF NUBANK');
      const nuIn = await imported(nubank, 100_000, '2026-10-12', 'Transferência recebida');
      const cardIn = await imported(nucard, 100_000, '2026-10-12', 'Pagamento recebido');
      const nuOut = await imported(nubank, -100_000, '2026-10-12', 'Pagamento de fatura');
      expect(await runLinker()).toBe(2);
      expect((await get(itauOut)).transfer_transaction_id).toBe(nuIn);
      expect((await get(nuOut)).transfer_transaction_id).toBe(cardIn);

      // Itaú conta paying the Nubank card breaks rule 2: never linked on its own, but offered to the person.
      const a = await imported(itau, -70_000, '2026-10-14', 'PIX TRANSF SERGIO');
      const b = await imported(nucard, 70_000, '2026-10-14', 'Pagamento recebido');
      expect(await runLinker()).toBe(0);
      const listed = await list();
      for (const id of [a, b]) {
        expect(listed.get(id)!.transfer_suggestion).toEqual({ confidence: 'sure', candidate_count: 1, counterpart_id: id === a ? b : a });
      }
      const sug = await op('budget_transfer_suggestions_list', { budget_id: B });
      expect(sug.status, JSON.stringify(sug.json)).toBe(200);
      const offered = sug.json.find((x: { id: string }) => x.id === a);
      expect(offered).toMatchObject({ basis: 'refused', confidence: 'sure', candidates: [{ transaction_id: b, rule: 'card_payment_other_bank' }] });
      const res = await op('budget_transfers_link', { budget_id: B, links: [{ transaction_id: a, counterpart_id: b }] });
      expect(res.status, JSON.stringify(res.json)).toBe(200);
      expect(res.json.warnings).toEqual([{ transaction_id: a, counterpart_id: b, rule: 'card_payment_other_bank' }]);
      expect((await get(a)).transfer_transaction_id).toBe(b);
    } finally {
      await setBanks([
        [itau, null],
        [nubank, null],
        [nucard, null],
      ]);
    }
  });
  test('account rules (budget-zkts): same-bank checking <-> savings still links, checking -> checking is refused', async () => {
    await reset();
    const setBanks = (labels: [string, string | null][]) =>
      Promise.all(labels.map(([id, label]) => pool.query('UPDATE accounts SET institution = $2 WHERE id = $1', [id, label])));
    await setBanks([
      [itau, 'Itaú Unibanco'],
      [itauSavings, 'itau'],
      [nubank, 'Nubank'],
    ]);
    try {
      const toSavingsOut = await imported(itau, -250_000, '2026-10-20', 'PIX TRANSF POUPANCA');
      const toSavingsIn = await imported(itauSavings, 250_000, '2026-10-20', 'Aplicacao poupanca');
      const fromSavingsOut = await imported(itauSavings, -90_000, '2026-10-22', 'Resgate poupanca');
      const fromSavingsIn = await imported(itau, 90_000, '2026-10-22', 'Resgate recebido');
      expect(await runLinker()).toBe(2);
      expect((await get(toSavingsOut)).transfer_transaction_id).toBe(toSavingsIn);
      expect((await get(fromSavingsOut)).transfer_transaction_id).toBe(fromSavingsIn);

      // Two checking accounts of one bank are refused: never linked, but offered.
      await setBanks([[nubank, 'itau']]);
      const a = await imported(itau, -40_000, '2026-10-25', 'PIX TRANSF');
      const c = await imported(nubank, 40_000, '2026-10-25', 'Transferência recebida');
      expect(await runLinker()).toBe(0);
      expect((await get(a)).transfer_transaction_id).toBeNull();
      expect((await list()).get(a)!.transfer_suggestion).toEqual({ confidence: 'sure', candidate_count: 1, counterpart_id: c });
    } finally {
      await setBanks([
        [itau, null],
        [itauSavings, null],
        [nubank, null],
      ]);
    }
  });

  test('account rules (budget-zkts): re-running the matcher leaves an existing link that breaks the rules untouched', async () => {
    await reset();
    await pool.query('UPDATE accounts SET institution = $2 WHERE id = $1', [itau, 'itau']);
    await pool.query('UPDATE accounts SET institution = $2 WHERE id = $1', [nucard, 'Nubank']);
    try {
      // Linked by hand before the rules existed (Itaú conta paying the Nubank card).
      const a = await imported(itau, -70_000, '2026-10-14', 'PIX TRANSF SERGIO');
      const b = await imported(nucard, 70_000, '2026-10-14', 'Pagamento recebido');
      const res = await op('budget_transfers_link', { budget_id: B, links: [{ transaction_id: a, counterpart_id: b }] });
      expect(res.status, JSON.stringify(res.json)).toBe(200);
      const snapshot = async () => (await pool.query('SELECT * FROM transactions WHERE budget_id = $1 ORDER BY id', [B])).rows;
      const links = async () => (await pool.query('SELECT * FROM transfer_links WHERE transaction_id = ANY($1) ORDER BY transaction_id', [[a, b]])).rows;
      const before = { rows: await snapshot(), links: await links() };
      expect(await runLinker()).toBe(0);
      expect(await runLinker()).toBe(0);
      expect({ rows: await snapshot(), links: await links() }).toEqual(before);
      expect((await get(a)).transfer_transaction_id).toBe(b);
      expect((await get(b)).transfer_transaction_id).toBe(a);
    } finally {
      await pool.query('UPDATE accounts SET institution = NULL WHERE id = ANY($1)', [[itau, nucard]]);
    }
  });
  test('account rules (budget-zkts): refused suggestions link through POST /transfers/link with their warning (card_outflow, cash_same_bank, savings -> card)', async () => {
    await reset();
    const setBanks = (labels: [string, string | null][]) =>
      Promise.all(labels.map(([id, label]) => pool.query('UPDATE accounts SET institution = $2 WHERE id = $1', [id, label])));
    await setBanks([
      [itau, 'itau'],
      [nubank, 'itau'],
      [itauSavings, 'itau'],
      [nucard, 'Nubank'],
      [itauCard, 'itau'],
    ]);
    try {
      const cardOut = await imported(nucard, -30_000, '2026-10-02', 'Compra');
      const cardIn = await imported(itauCard, 30_000, '2026-10-02', 'Estorno');
      const sameBankOut = await imported(itau, -45_000, '2026-10-04', 'PIX TRANSF');
      const sameBankIn = await imported(nubank, 45_000, '2026-10-04', 'Transferência recebida');
      const savingsOut = await imported(itauSavings, -55_000, '2026-10-06', 'Resgate');
      const savingsIn = await imported(nucard, 55_000, '2026-10-06', 'Pagamento recebido');
      expect(await runLinker()).toBe(0);
      const sug = (await op('budget_transfer_suggestions_list', { budget_id: B })).json as {
        id: string;
        basis: string;
        candidates: { transaction_id: string; rule?: string }[];
      }[];
      const cases = [
        [cardOut, cardIn, 'card_outflow'],
        [sameBankOut, sameBankIn, 'cash_same_bank'],
        [savingsOut, savingsIn, 'card_payment_other_bank'],
      ] as const;
      for (const [out, inn, rule] of cases) {
        expect(sug.find((x) => x.id === out)).toMatchObject({ basis: 'refused', candidates: [{ transaction_id: inn, rule }] });
        const res = await op('budget_transfers_link', { budget_id: B, links: [{ transaction_id: out, counterpart_id: inn }] });
        expect(res.status, JSON.stringify(res.json)).toBe(200);
        expect(res.json.warnings).toEqual([{ transaction_id: out, counterpart_id: inn, rule }]);
        expect(res.json.linked.sort()).toEqual([out, inn].sort());
        expect((await get(out)).transfer_transaction_id).toBe(inn);
        expect((await get(inn)).transfer_transaction_id).toBe(out);
      }
    } finally {
      await setBanks([
        [itau, null],
        [nubank, null],
        [itauSavings, null],
        [nucard, null],
        [itauCard, null],
      ]);
    }
  });

  test('account rules (budget-zkts): "not a transfer" dismisses a refused suggestion for good, and clearing it brings it back', async () => {
    await reset();
    await pool.query('UPDATE accounts SET institution = $2 WHERE id = $1', [itau, 'itau']);
    await pool.query('UPDATE accounts SET institution = $2 WHERE id = $1', [nucard, 'Nubank']);
    try {
      const a = await imported(itau, -70_000, '2026-10-14', 'PIX TRANSF SERGIO');
      const b = await imported(nucard, 70_000, '2026-10-14', 'Pagamento recebido');
      expect((await list()).get(a)!.transfer_suggestion).toMatchObject({ confidence: 'sure', counterpart_id: b });
      const dismissed = await op('budget_transfers_mark', { budget_id: B, transaction_ids: [a, b], state: 'dismissed' });
      expect(dismissed.status, JSON.stringify(dismissed.json)).toBe(200);
      for (const id of [a, b]) expect((await list()).get(id)!.transfer_suggestion).toBeNull();
      const sug = await op('budget_transfer_suggestions_list', { budget_id: B });
      expect(sug.json.some((x: { id: string }) => x.id === a)).toBe(false);
      expect(await runLinker()).toBe(0);
      await op('budget_transfers_mark', { budget_id: B, transaction_ids: [a, b], state: null });
      expect((await list()).get(a)!.transfer_suggestion).toMatchObject({ confidence: 'sure', counterpart_id: b });
    } finally {
      await pool.query('UPDATE accounts SET institution = NULL WHERE id = ANY($1)', [[itau, nucard]]);
    }
  });
});
