/**
 * Potential duplicates (budget-slqx): a reconciliation transfer and a real
 * imported row for the same money. DB-gated.
 */
import { fillBankColumns } from '../../connections/testing';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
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
    // Same account, outside the window (8 days apart > 7).
    await synced(card, 120_000, '2026-12-09', 'RECEBIDO PIX TARDE');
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
    expect(undo.json).toEqual({ undone: true, reason: null });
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
    expect(undo.json).toEqual({ undone: true, reason: null });
    expect((await op('budget_duplicates_list', { budget_id: B })).json).toHaveLength(1);
    expect((await op('budget_duplicates_undo', { budget_id: B, step_id: res.json.step_id })).json).toEqual({ undone: false, reason: 'already_undone' });
  });
});

describe.skipIf(!dbReady)('a transfer entered by hand next to a bank row (budget-ylp1)', () => {
  const owner: IdentityUser = { ...user, id: newId(), email: 'ylp1-hand@syscd.local' };
  const handApp = new Hono();
  handApp.onError(httpOnError);
  handApp.use('*', (c, next) => {
    c.set('user', owner);
    return next();
  });
  handApp.route('/', budget);
  const call = makeOpCaller(handApp, contracts);
  const ok = async (name: string, input: Record<string, unknown> = {}) => {
    const res = await call(name, { budget_id: b, ...input });
    expect(res.status, `${name} ${JSON.stringify(res.json)}`).toBeLessThan(300);
    return res.json;
  };

  let b: string;
  let conta: string;
  let poupanca: string;
  let fundo: string;
  let food: string;
  let rent: string;
  beforeAll(async () => {
    await pool.query(`INSERT INTO users (id, google_sub, email, role, status) VALUES ($1,$2,$3,'user','active')`, [owner.id, owner.id, owner.email]);
  });
  beforeEach(async () => {
    [b, conta, poupanca, fundo, food, rent] = Array.from({ length: 6 }, () => newId()) as [string, string, string, string, string, string];
    await pool.query('INSERT INTO budgets (id, name, owner_user_id) VALUES ($1,$2,$3)', [b, 'ylp1', owner.id]);
    await pool.query(
      `INSERT INTO accounts (id, budget_id, name, type, account_group, on_budget) VALUES
       ($1,$4,'Conta','checking','CASH',true),($2,$4,'Poupança','savings','CASH',true),($3,$4,'Fundo','savings','CASH',false)`,
      [conta, poupanca, fundo, b],
    );
    const group = newId();
    await pool.query('INSERT INTO category_groups (id, budget_id, name) VALUES ($1,$2,$3)', [group, b, 'G']);
    await pool.query(`INSERT INTO categories (id, budget_id, group_id, name) VALUES ($1,$3,$4,'Food'),($2,$3,$4,'Rent')`, [food, rent, b, group]);
  });
  afterEach(async () => {
    await pool.query('DELETE FROM budgets WHERE id = $1', [b]);
  });
  afterAll(async () => {
    await pool.query('DELETE FROM users WHERE id = $1', [owner.id]);
  });

  const day = (n: number) => `2026-12-${String(n).padStart(2, '0')}`;
  const payee = async (name: string) =>
    (await pool.query<{ id: string }>('INSERT INTO payees (budget_id, name) VALUES ($1,$2) ON CONFLICT (budget_id, name) DO UPDATE SET name = EXCLUDED.name RETURNING id', [b, name])).rows[0]!.id;
  /** A cleared row the bank sent, in the balance of its account. */
  const bank = async (account: string, amount: number, date: string, over: Record<string, unknown> = {}) => {
    const f = { payee_id: await payee('Pix'), category_id: null, memo: null, flag_color: null, transfer_account_id: null, ...over };
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO transactions (budget_id, account_id, date, amount, payee_id, category_id, memo, flag_color, transfer_account_id, cleared, approved, repeat, deleted, import_id, import_payee_name)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'cleared',true,'never',false,$10,'Pix') RETURNING id`,
      [b, account, date, amount, f.payee_id, f.category_id, f.memo, f.flag_color, f.transfer_account_id, `ylp1:${++seq}`],
    );
    await pool.query('UPDATE accounts SET cleared_balance = cleared_balance + $2 WHERE id = $1', [account, amount]);
    return rows[0]!.id;
  };
  /** 50.00 from Conta to the other account, entered in the register of Conta. Returns the two rows. */
  const hand = async (date: string, over: Record<string, unknown> = {}, to = 'Poupança') => {
    const { id } = await ok('budget_transactions_create', {
      txn: { account_id: conta, date, payee: `Transfer : ${to}`, category_id: null, memo: '', outflow: 50_000, inflow: 0, cleared: 'uncleared', approved: true, flag: null, repeat: 'never', ...over },
    });
    return { out: id as string, inn: (await txn(id)).transfer_transaction_id! };
  };
  const list = async (): Promise<[string, string][]> =>
    (await ok('budget_duplicates_list')).map((d: { reconciliation: { transaction_id: string }; bank: { transaction_id: string } }) => [d.reconciliation.transaction_id, d.bank.transaction_id]);
  const keep = async (r: string, k: string) => (await ok('budget_duplicates_keep_bank_row', { reconciliation_id: r, bank_transaction_id: k })).step_id as string;
  const undo = async (step_id: string) => (await ok('budget_duplicates_undo', { step_id })).undone as boolean;
  const refused = async (r: string, k: string) => {
    for (const name of ['budget_duplicates_keep_bank_row', 'budget_duplicates_dismiss']) {
      expect(await call(name, { budget_id: b, reconciliation_id: r, bank_transaction_id: k }), name).toMatchObject({ status: 404, json: { code: 'duplicate_pair_changed' } });
    }
  };
  /** Everything a decision may change. */
  const state = async () => ({
    rows: (await pool.query(
      `SELECT id, account_id, date::text, amount, cleared, approved, payee_id, category_id, memo, flag_color, flag_name, transfer_account_id, transfer_transaction_id, deleted
         FROM transactions WHERE budget_id = $1 ORDER BY id`, [b])).rows,
    links: (await pool.query(
      `SELECT transaction_id, peer_transaction_id, method, prev_payee_id, prev_category_id, prev_transfer_account_id, created_mirror FROM transfer_links WHERE budget_id = $1 ORDER BY 1`, [b])).rows,
    marks: (await pool.query('SELECT transaction_id, state FROM transfer_marks WHERE budget_id = $1 ORDER BY 1', [b])).rows,
    balances: (await pool.query('SELECT name, cleared_balance::int AS c, uncleared_balance::int AS u FROM accounts WHERE budget_id = $1 ORDER BY name', [b])).rows,
  });
  const total = async (account: string) =>
    (await pool.query<{ n: number }>('SELECT (cleared_balance + uncleared_balance)::int AS n FROM accounts WHERE id = $1', [account])).rows[0]!.n;
  const expectPair = async (a: string, c: string) => {
    const [x, y] = [await txn(a), await txn(c)];
    expect([x.transfer_transaction_id, x.transfer_account_id, x.deleted]).toEqual([c, y.account_id, false]);
    expect([y.transfer_transaction_id, y.transfer_account_id, y.deleted]).toEqual([a, x.account_id, false]);
  };

  test('is offered up to 7 days apart, from either side; keep puts the bank row in its place and undo brings all back', async () => {
    for (const [n, side] of [[10, 'out'], [17, 'out'], [3, 'inn']] as const) {
      const h = await hand(day(10), { cleared: 'cleared' });
      const [account, amount] = side === 'out' ? [conta, -50_000] : [poupanca, 50_000];
      const k = await bank(account, amount, day(n));
      const before = await state();
      expect((await ok('budget_duplicates_list'))).toMatchObject([
        { source: 'by_hand', account_id: account, account_name: side === 'out' ? 'Conta' : 'Poupança', reconciliation: { transaction_id: h[side] }, bank: { transaction_id: k }, days_apart: Math.abs(n - 10), other_account_id: side === 'out' ? poupanca : conta },
      ]);
      const step = await keep(h[side], k);
      const stays = side === 'out' ? h.inn : h.out;
      await expectPair(k, stays);
      expect(await txn(h[side])).toMatchObject({ deleted: true });
      expect([await total(conta), await total(poupanca), await list()]).toEqual([-50_000, 50_000, []]);
      expect(await undo(step)).toBe(true);
      expect(await state()).toEqual(before);
      expect(await undo(step)).toBe(false);
      await keep(h[side], k);
      await pool.query('DELETE FROM transactions WHERE budget_id = $1', [b]);
      await pool.query('UPDATE accounts SET cleared_balance = 0, uncleared_balance = 0 WHERE budget_id = $1', [b]);
    }
  });

  test('a bank row that waits for that account since before is offered next to an entry of another day, and waits again after undo and unlink', async () => {
    const waits = await bank(conta, -50_000, day(4), { transfer_account_id: poupanca });
    await pool.query(`INSERT INTO transfer_marks (transaction_id, budget_id, state) VALUES ($1,$2,'manual')`, [waits, b]);
    const h = await hand(day(9));
    const before = await state();
    expect(await list()).toEqual([[h.out, waits]]);
    const step = await keep(h.out, waits);
    await expectPair(waits, h.inn);
    expect([await total(conta), await total(poupanca)]).toEqual([-50_000, 50_000]);
    expect(await undo(step)).toBe(true);
    expect(await state()).toEqual(before);
    await keep(h.out, waits);
    await ok('budget_transfers_unlink', { transaction_ids: [waits] });
    expect(await txn(waits)).toMatchObject({ transfer_account_id: poupanca, transfer_transaction_id: null, deleted: false });
    // One that waits for another account is another transfer.
    await pool.query('UPDATE transactions SET transfer_account_id = $2 WHERE id = $1', [waits, fundo]);
    const again = await hand(day(9));
    expect(await list()).toEqual([]);
    await refused(again.out, waits);
  });

  test('is not offered, and keep and dismiss answer 404, when either row does not fit', async () => {
    const cases: Record<string, (h: { out: string; inn: string }, k: string) => Promise<unknown>> = {
      '8 days apart': (_h, k) => pool.query('UPDATE transactions SET date = $2 WHERE id = $1', [k, day(18)]),
      'other amount': (_h, k) => pool.query('UPDATE transactions SET amount = -50001 WHERE id = $1', [k]),
      'other sign': (_h, k) => pool.query('UPDATE transactions SET amount = 50000 WHERE id = $1', [k]),
      'other account': (_h, k) => pool.query('UPDATE transactions SET account_id = $2 WHERE id = $1', [k, fundo]),
      'hand row reconciled': (h) => pool.query(`UPDATE transactions SET cleared = 'reconciled' WHERE id = $1`, [h.out]),
      'hand row upcoming': (h) => pool.query('UPDATE transactions SET upcoming = true WHERE id = $1', [h.out]),
      'hand row split': (h) => pool.query('INSERT INTO subtransactions (transaction_id, budget_id, amount) VALUES ($1,$2,-50000)', [h.out, b]),
      'hand row deleted': (h) => ok('budget_transactions_delete', { id: h.out }),
      'hand row without its other side': (h) => pool.query('UPDATE transactions SET transfer_transaction_id = NULL WHERE id = $1', [h.out]),
      'other side does not point back': (h) => pool.query('UPDATE transactions SET transfer_transaction_id = NULL WHERE id = $1', [h.inn]),
      'other side deleted': (h) => pool.query('UPDATE transactions SET deleted = true WHERE id = $1', [h.inn]),
      'hand row from a file': (h) => pool.query(`UPDATE transactions SET import_id = 'csv:1' WHERE id = $1`, [h.out]),
      'an ordinary hand row': (h) => ok('budget_transactions_update', { id: h.out, patch: { payee: 'Loja' } }),
      'bank row with a category': (_h, k) => pool.query('UPDATE transactions SET category_id = $2 WHERE id = $1', [k, food]),
      'bank row split': (_h, k) => pool.query('INSERT INTO subtransactions (transaction_id, budget_id, amount) VALUES ($1,$2,-50000)', [k, b]),
      'bank row "not a transfer"': (_h, k) => ok('budget_transfers_mark', { transaction_ids: [k], state: 'dismissed' }),
      'bank row linked': async (_h, k) => ok('budget_transfers_link', { links: [{ transaction_id: k, account_id: poupanca }] }),
      'bank row deleted': (_h, k) => pool.query('UPDATE transactions SET deleted = true WHERE id = $1', [k]),
      'bank row upcoming': (_h, k) => pool.query('UPDATE transactions SET upcoming = true WHERE id = $1', [k]),
      'bank row not from the bank': (_h, k) => pool.query('UPDATE transactions SET import_id = NULL WHERE id = $1', [k]),
    };
    for (const [name, change] of Object.entries(cases)) {
      const h = await hand(day(10));
      const k = await bank(conta, -50_000, day(10));
      expect(await list(), name).toEqual([[h.out, k]]);
      await change(h, k);
      const before = await state();
      expect((await list()).filter(([r, bankRow]) => r === h.out && bankRow === k), name).toEqual([]);
      await refused(h.out, k);
      expect(await state(), name).toEqual(before);
      await pool.query('DELETE FROM transactions WHERE budget_id = $1', [b]);
    }
  }, 60_000);

  /** 50.00 from Conta to another account where the app created the side in Conta. The same two rows as by hand. */
  const created = async (date: string, over: Record<string, unknown> = {}, to = 'Poupança') => {
    const h = await hand(date, over, to);
    await pool.query('UPDATE transactions SET reconciliation_transfer = true WHERE id = $1', [h.out]);
    return h;
  };
  const wholePairs = async () => {
    const { rows } = await pool.query(
      `SELECT t.id FROM transactions t LEFT JOIN transactions o ON o.id = t.transfer_transaction_id AND NOT o.deleted
         AND o.transfer_transaction_id = t.id AND o.account_id = t.transfer_account_id AND t.account_id = o.transfer_account_id AND o.amount = -t.amount
        WHERE t.budget_id = $1 AND NOT t.deleted AND t.transfer_transaction_id IS NOT NULL AND o.id IS NULL`, [b]);
    expect(rows).toEqual([]);
    const { rows: off } = await pool.query(
      `SELECT a.name FROM accounts a WHERE a.budget_id = $1 AND a.cleared_balance + a.uncleared_balance <>
         (SELECT COALESCE(SUM(t.amount), 0) FROM transactions t WHERE t.account_id = a.id AND NOT t.deleted AND NOT t.upcoming)`, [b]);
    expect(off).toEqual([]);
  };

  test('undo refuses when the amount or the account of the other side is another one since, also when both come at once', async () => {
    const changes: Record<string, (k: string, other: string) => [string, Record<string, unknown>]> = {
      'amount of the bank row': (k) => [k, { outflow: 70_000, inflow: 0 }],
      'amount of the other side': (_k, other) => [other, { outflow: 0, inflow: 70_000 }],
      'account of the other side': (_k, other) => [other, { account_id: fundo }],
    };
    for (const [source, make] of [['by hand', hand], ['created', created]] as const) {
      for (const [name, change] of Object.entries(changes)) {
        const h = await make(day(10));
        const k = await bank(conta, -50_000, day(10));
        const step_id = await keep(h.out, k);
        const [id, patch] = change(k, h.inn);
        await ok('budget_transactions_update', { id, patch });
        const before = await state();
        expect(await ok('budget_duplicates_undo', { step_id }), `${source}: ${name}`).toEqual({ undone: false, reason: 'changed' });
        expect(await state()).toEqual(before);
        await wholePairs();
        await pool.query('DELETE FROM transactions WHERE budget_id = $1', [b]);
        await pool.query('UPDATE accounts SET cleared_balance = 0, uncleared_balance = 0 WHERE budget_id = $1', [b]);
      }
    }
    for (let i = 0; i < 12; i++) {
      const h = await hand(day(10));
      const k = await bank(conta, -50_000, day(10));
      const step_id = await keep(h.out, k);
      const [id, patch] = Object.values(changes)[i % 3]!(k, h.inn);
      const both = [() => call('budget_duplicates_undo', { budget_id: b, step_id }), () => call('budget_transactions_update', { budget_id: b, id, patch })];
      const answers = await Promise.all((i % 2 ? both : both.reverse()).map((f) => f()));
      for (const { status } of answers) expect(status).toBeLessThan(500);
      await wholePairs();
    }
  }, 60_000);

  test('a reconciled row is never offered nor deleted, also one the app created', async () => {
    for (const make of [hand, created]) {
      const h = await make(day(10));
      const k = await bank(conta, -50_000, day(10));
      expect(await list()).toContainEqual([h.out, k]);
      await pool.query(`UPDATE transactions SET cleared = 'reconciled' WHERE id = $1`, [h.out]);
      expect(await list()).toEqual([]);
      await refused(h.out, k);
      await pool.query('DELETE FROM transactions WHERE budget_id = $1', [b]);
    }
  });

  test('the item names the category keep takes off the bank row, and says when the other side is not there yet; keep does the same', async () => {
    const offered = async () => {
      const [d, ...more] = await ok('budget_duplicates_list');
      expect(more).toEqual([]);
      return { loses: d.loses_category_id, waits: d.other_side_waits };
    };
    for (const [to, category_id, complete, expected] of [
      ['Poupança', food, true, { loses: food, waits: false }],
      ['Poupança', null, true, { loses: null, waits: false }],
      ['Poupança', food, false, { loses: food, waits: true }],
      ['Fundo', food, true, { loses: null, waits: false }],
      ['Fundo', food, false, { loses: null, waits: true }],
    ] as const) {
      const h = await created(day(10), {}, to);
      if (!complete) {
        await pool.query('UPDATE transactions SET transfer_transaction_id = NULL WHERE id = $1', [h.out]);
        await pool.query('DELETE FROM transactions WHERE id = $1', [h.inn]);
      }
      const k = await bank(conta, -50_000, day(10), { category_id });
      expect(await offered()).toEqual(expected);
      const before = await state();
      const step = await keep(h.out, k);
      const kept = await txn(k);
      expect({ loses: kept.category_id === category_id ? null : category_id, waits: kept.transfer_transaction_id === null }).toEqual(expected);
      expect(await undo(step)).toBe(true);
      expect(await state()).toEqual(before);
      await pool.query('DELETE FROM transactions WHERE budget_id = $1', [b]);
    }
    // One entered by hand is complete and next to a bank row without a category.
    await hand(day(10));
    await bank(conta, -50_000, day(10));
    expect(await offered()).toEqual({ loses: null, waits: false });
  });

  test('memo and flag typed by hand go to the bank row where it has none; undo takes back only what was written', async () => {
    const own = async (id: string) => (await pool.query('SELECT memo, flag_color FROM transactions WHERE id = $1', [id])).rows[0];
    const h = await hand(day(10), { memo: 'aluguel', flag: 'red' });
    const k = await bank(conta, -50_000, day(10));
    const step = await keep(h.out, k);
    expect(await own(k)).toEqual({ memo: 'aluguel', flag_color: 'red' });
    // The person changes the memo since: undo leaves that, and takes the flag off.
    await pool.query(`UPDATE transactions SET memo = 'meu' WHERE id = $1`, [k]);
    expect(await undo(step)).toBe(true);
    expect([await own(k), await own(h.out)]).toEqual([{ memo: 'meu', flag_color: null }, { memo: 'aluguel', flag_color: 'red' }]);
    await pool.query(`UPDATE transactions SET flag_color = 'blue' WHERE id = $1`, [k]);
    const again = await keep(h.out, k);
    expect(await own(k)).toEqual({ memo: 'meu', flag_color: 'blue' });
    expect(await undo(again)).toBe(true);
    expect(await own(k)).toEqual({ memo: 'meu', flag_color: 'blue' });
  });

  test('the memo and flag of a row the app created go along too; two memos: the bank row keeps its own, and the item says so (budget-j6tg)', async () => {
    const own = async (id: string) => (await pool.query('SELECT memo, flag_color FROM transactions WHERE id = $1', [id])).rows[0];
    for (const make of [hand, created]) {
      for (const [mine, theirs, kept, loses] of [
        ['aluguel', null, 'aluguel', false],
        ['aluguel', 'do banco', 'do banco', true],
        ['aluguel', 'aluguel ', 'aluguel ', false],
        ['  ', 'do banco', 'do banco', false],
        ['  ', null, null, false],
        ['', 'do banco', 'do banco', false],
      ] as const) {
        const h = await make(day(10), { memo: mine, flag: 'red' });
        const k = await bank(conta, -50_000, day(10), { memo: theirs });
        const before = await state();
        expect(await ok('budget_duplicates_list')).toMatchObject([{ loses_memo: loses }]);
        const step = await keep(h.out, k);
        expect(await own(k)).toEqual({ memo: kept, flag_color: 'red' });
        expect(await undo(step)).toBe(true);
        expect(await state()).toEqual(before);
        await pool.query('DELETE FROM transactions WHERE budget_id = $1', [b]);
      }
    }
  });

  test('undo never brings back a category that was deleted or moved into another one since (budget-diwi)', async () => {
    const category = async (id: string) => (await txn(id)).category_id;
    const clean = () => pool.query('DELETE FROM transactions WHERE budget_id = $1', [b]);
    const gone = newId();
    await pool.query(`INSERT INTO categories (id, budget_id, group_id, name) SELECT $1, budget_id, group_id, 'Gone' FROM categories WHERE id = $2`, [gone, food]);
    // Inside the budget keep takes it off the bank row, so it can be deleted, or merged away.
    for (const destination_id of [undefined, rent]) {
      const id = destination_id ? food : gone;
      const h = await created(day(10));
      const k = await bank(conta, -50_000, day(10), { category_id: id });
      const step = await keep(h.out, k);
      await ok('budget_categories_delete', { id, ...(destination_id && { destination_id }) });
      expect(await undo(step)).toBe(true);
      expect(await category(k)).toBeNull();
      await expectPair(h.out, h.inn);
      await clean();
    }
    // Outside the budget the rows have it: they follow, and what the bank row got from the deleted row is still taken off.
    const [first, second] = [newId(), newId()];
    await pool.query(`INSERT INTO categories (id, budget_id, group_id, name) SELECT x.id, budget_id, group_id, x.id FROM categories, unnest($2::text[]) AS x(id) WHERE categories.id = $1`, [rent, [first, second]]);
    for (const [id, bankHad] of [[first, false], [second, true]] as const) {
      const h = await hand(day(10), { category_id: id }, 'Fundo');
      const k = await bank(conta, -50_000, day(10), bankHad ? { category_id: id, transfer_account_id: fundo } : {});
      const step = await keep(h.out, k);
      await ok('budget_categories_delete', { id, destination_id: rent });
      expect(await undo(step)).toBe(true);
      expect([await category(h.out), await category(k)]).toEqual([rent, bankHad ? rent : null]);
      await clean();
    }
    // The other side of the transfer has it, and the bank replaces the side without one.
    const third = newId();
    await pool.query(`INSERT INTO categories (id, budget_id, group_id, name) SELECT $1, budget_id, group_id, 'Third' FROM categories WHERE id = $2`, [third, rent]);
    const h = await hand(day(10), { category_id: third }, 'Fundo');
    const step = await keep(h.inn, await bank(fundo, 50_000, day(10)));
    await ok('budget_categories_delete', { id: third, destination_id: rent });
    expect(await undo(step)).toBe(true);
    expect(await category(h.out)).toBe(rent);
    // Keep took it off the other side too, because the account was inside the budget at that moment.
    const onBudget = (on: boolean) => pool.query('UPDATE accounts SET on_budget = $2 WHERE id = $1', [fundo, on]);
    await onBudget(true);
    const again = await keep(h.inn, (await list())[0]![1]);
    expect(await category(h.out)).toBeNull();
    await onBudget(false);
    await ok('budget_categories_delete', { id: rent });
    expect(await undo(again)).toBe(true);
    expect(await category(h.out)).toBeNull();
  });

  test('a transfer to an account outside the budget keeps its category, whichever side the bank row replaces', async () => {
    const h = await hand(day(10), { category_id: food }, 'Fundo');
    expect((await txn(h.out)).category_id).toBe(food);
    const [kOut, kIn] = [await bank(conta, -50_000, day(11)), await bank(fundo, 50_000, day(11))];
    const before = await state();
    const first = await keep(h.out, kOut);
    expect((await txn(kOut)).category_id).toBe(food);
    expect(await undo(first)).toBe(true);
    expect(await state()).toEqual(before);
    const second = await keep(h.inn, kIn);
    expect([(await txn(h.out)).category_id, (await txn(kIn)).category_id]).toEqual([food, null]);
    expect(await undo(second)).toBe(true);
    expect(await state()).toEqual(before);
    // A waiting bank row with a category of its own keeps that one.
    await pool.query('UPDATE transactions SET transfer_account_id = $2, category_id = $3 WHERE id = $1', [kOut, fundo, rent]);
    await keep(h.out, kOut);
    expect((await txn(kOut)).category_id).toBe(rent);
  });

  test('undo leaves a category picked since, and gives none back to a transfer that is inside the budget by then', async () => {
    const h = await hand(day(10), { category_id: food }, 'Fundo');
    const k = await bank(conta, -50_000, day(11));
    const first = await keep(h.out, k);
    await pool.query('UPDATE transactions SET category_id = $2 WHERE id = $1', [k, rent]);
    expect(await undo(first)).toBe(true);
    expect([(await txn(k)).category_id, (await txn(h.out)).category_id]).toEqual([rent, food]);
    await pool.query('UPDATE transactions SET category_id = NULL WHERE id = $1', [k]);
    const second = await keep(h.out, k);
    await pool.query('UPDATE accounts SET on_budget = true WHERE id = $1', [fundo]);
    expect(await undo(second)).toBe(true);
    await expectPair(h.out, h.inn);
    expect([(await txn(k)).category_id, (await txn(h.out)).category_id]).toEqual([null, null]);
  });

  test('after keep, unlinking leaves no transfer payee on either row', async () => {
    const pix = await payee('Pix');
    const h = await hand(day(10));
    const k = await bank(conta, -50_000, day(10));
    await keep(h.out, k);
    await ok('budget_transfers_unlink', { transaction_ids: [k] });
    expect(await txn(k)).toMatchObject({ payee_id: pix, transfer_account_id: null, transfer_transaction_id: null, deleted: false });
    expect(await txn(h.inn)).toMatchObject({ payee_id: null, transfer_account_id: null, transfer_transaction_id: null, deleted: false });
    // The side that stays is a bank row: it gets the payee of its bank text back.
    const other = await bank(poupanca, 50_000, day(20));
    await ok('budget_transactions_update', { id: other, patch: { payee: 'Transfer : Conta' } });
    const made = (await txn(other)).transfer_transaction_id!;
    const k2 = await bank(conta, -50_000, day(20));
    await keep(made, k2);
    await ok('budget_transfers_unlink', { transaction_ids: [other] });
    expect(await txn(other)).toMatchObject({ payee_id: pix, transfer_account_id: null, deleted: false });
  });

  test('both sides replaced one after the other, undone in either order; one bank row next to two entries', async () => {
    const h = await hand(day(10));
    const [kOut, kIn] = [await bank(conta, -50_000, day(10)), await bank(poupanca, 50_000, day(12))];
    // The matcher would link the two bank rows; the person decided one by one.
    const before = await state();
    const [first, second] = [await keep(h.out, kOut), await keep(h.inn, kIn)];
    await expectPair(kOut, kIn);
    expect([await total(conta), await total(poupanca)]).toEqual([-50_000, 50_000]);
    // The first one cannot go back while the second holds, and nothing changes.
    const both = await state();
    expect(await undo(first)).toBe(false);
    expect(await state()).toEqual(both);
    expect([await undo(second), await undo(first)]).toEqual([true, true]);
    expect(await state()).toEqual(before);

    const twin = await hand(day(9));
    expect((await list()).filter(([, k]) => k === kOut)).toEqual([[h.out, kOut], [twin.out, kOut]]);
    await keep(h.out, kOut);
    expect((await list()).filter(([, k]) => k === kOut)).toEqual([]);
    await refused(twin.out, kOut);
  });

  test('"not the same" hides only that pair, and the payee merged between keep and undo is the one that stays', async () => {
    const h = await hand(day(10));
    const [k, k2] = [await bank(conta, -50_000, day(10)), await bank(conta, -50_000, day(12))];
    const { step_id } = await ok('budget_duplicates_dismiss', { reconciliation_id: h.out, bank_transaction_id: k });
    expect(await list()).toEqual([[h.out, k2]]);
    expect(await undo(step_id)).toBe(true);
    expect(await list()).toEqual([[h.out, k], [h.out, k2]]);
    const [from, into] = [await payee('Pix'), await payee('Pix recebido')];
    const step = await keep(h.out, k);
    await ok('budget_payees_merge', { id: from, target_id: into });
    expect(await undo(step)).toBe(true);
    expect((await txn(k)).payee_id).toBe(into);
  });

  describe('the whole transfer twice, by hand and from the bank (budget-cxvi)', () => {
    /** 50.00 from Conta to Poupança from the bank, both rows linked to each other. */
    const bankPair = async (outDay: number, inDay: number, over: { out?: Record<string, unknown>; inn?: Record<string, unknown> } = {}, [from, to] = [conta, poupanca]) => {
      const out = await bank(from, -50_000, day(outDay), over.out);
      const inn = await bank(to, 50_000, day(inDay), over.inn);
      await ok('budget_transfers_link', { links: [{ transaction_id: out, counterpart_id: inn }] });
      return { out, inn };
    };
    const doubles = async (): Promise<[string, string][]> =>
      (await ok('budget_duplicates_doubles_list')).map((d: Record<'by_hand' | 'bank', { out_transaction_id: string }>) => [d.by_hand.out_transaction_id, d.bank.out_transaction_id]);
    const keepBank = async (h: string, k: string) => (await ok('budget_duplicates_keep_bank_transfer', { by_hand_out_id: h, bank_out_id: k })).step_id as string;
    const dismiss = async (h: string, k: string) => (await ok('budget_duplicates_dismiss', { reconciliation_id: h, bank_transaction_id: k })).step_id as string;
    const notOffered = async (h: string, k: string) => {
      expect(await doubles()).toEqual([]);
      expect((await call('budget_duplicates_keep_bank_transfer', { budget_id: b, by_hand_out_id: h, bank_out_id: k })).json).toMatchObject({ code: 'duplicate_pair_changed' });
      expect((await call('budget_duplicates_dismiss', { budget_id: b, reconciliation_id: h, bank_transaction_id: k })).status).toBe(404);
    };

    test('is offered as one item; keep deletes both rows entered by hand and gives the bank rows only their memo; undo brings all back', async () => {
      const h = await hand(day(10), { memo: 'rent help' });
      const k = await bankPair(12, 17);
      const before = await state();
      expect(await ok('budget_duplicates_list')).toEqual([]);
      expect(await ok('budget_duplicates_doubles_list')).toEqual([{
        from_account_id: conta, from_account_name: 'Conta', to_account_id: poupanca, to_account_name: 'Poupança', amount: 50_000,
        by_hand: { out_transaction_id: h.out, out_date: day(10), in_transaction_id: h.inn, in_date: day(10) },
        bank: { out_transaction_id: k.out, out_date: day(12), in_transaction_id: k.inn, in_date: day(17) },
        loses_category_id: null, loses_memo: false,
      }]);
      const step = await keepBank(h.out, k.out);
      expect(await doubles()).toEqual([]);
      const after = await state();
      const others = (s: typeof before) => s.rows.filter((r) => r.id !== h.out && r.id !== h.inn);
      expect(others(after)).toEqual(others(before).map((r) => ({ ...r, memo: 'rent help' })));
      expect([after.links, after.marks]).toEqual([before.links, before.marks]);
      expect([(await txn(h.out)).deleted, (await txn(h.inn)).deleted]).toEqual([true, true]);
      expect([await total(conta), await total(poupanca)]).toEqual([-50_000, 50_000]);
      expect(await undo(step)).toBe(true);
      expect(await state()).toEqual(before);
      expect(await doubles()).toEqual([[h.out, k.out]]);
      expect(await ok('budget_duplicates_undo', { step_id: step })).toEqual({ undone: false, reason: 'already_undone' });
      expect(await state()).toEqual(before);
    });

    test('is not offered, and keep and dismiss answer 404, when it does not fit', async () => {
      const fresh = async (work: () => Promise<[string, string]>) => {
        const pair = await work();
        await notOffered(...pair);
        await pool.query('DELETE FROM transactions WHERE budget_id = $1', [b]);
      };
      // 8 days on one side.
      await fresh(async () => [(await hand(day(10))).out, (await bankPair(18, 17)).out]);
      await fresh(async () => [(await hand(day(10))).out, (await bankPair(17, 18)).out]);
      // The other direction, another account, another amount.
      await fresh(async () => [(await hand(day(10))).out, (await bankPair(10, 10, {}, [poupanca, conta])).out]);
      await fresh(async () => [(await hand(day(10), {}, 'Fundo')).out, (await bankPair(10, 10)).out]);
      await fresh(async () => [(await hand(day(10), { outflow: 60_000 })).out, (await bankPair(10, 10)).out]);
      await pool.query('UPDATE accounts SET on_budget = true WHERE id = $1', [fundo]);
      await fresh(async () => [(await hand(day(10))).out, (await bankPair(10, 10, {}, [fundo, poupanca])).out]);
      // One row of the one or the other is of the other kind.
      for (const side of ['out', 'inn'] as const) {
        await fresh(async () => {
          const [h, k] = [await hand(day(10)), await bankPair(10, 10)];
          await pool.query('UPDATE transactions SET import_id = $2 WHERE id = $1', [h[side], `ylp1:${++seq}`]);
          return [h.out, k.out];
        });
        await fresh(async () => {
          const [h, k] = [await hand(day(10)), await bankPair(10, 10)];
          await pool.query('UPDATE transactions SET import_id = NULL WHERE id = $1', [k[side]]);
          return [h.out, k.out];
        });
        await fresh(async () => {
          const [h, k] = [await hand(day(10)), await bankPair(10, 10)];
          await pool.query('INSERT INTO subtransactions (transaction_id, budget_id, amount) VALUES ($1,$2,-50000)', [h[side], b]);
          return [h.out, k.out];
        });
        // Reconciled or upcoming.
        for (const set of [`cleared = 'reconciled'`, 'upcoming = true']) {
          await fresh(async () => {
            const [h, k] = [await hand(day(10)), await bankPair(10, 10)];
            await pool.query(`UPDATE transactions SET ${set} WHERE id = $1`, [h[side]]);
            return [h.out, k.out];
          });
        }
      }
      // Two rows of the bank that are not linked: those are two single duplicates.
      const h = await hand(day(10));
      const [out, inn] = [await bank(conta, -50_000, day(10)), await bank(poupanca, 50_000, day(10))];
      await notOffered(h.out, inn);
      expect((await call('budget_duplicates_keep_bank_transfer', { budget_id: b, by_hand_out_id: h.out, bank_out_id: out })).status).toBe(404);
      expect((await list()).sort()).toEqual([[h.out, out], [h.inn, inn]].sort() as [string, string][]);
    });

    test('the closest go together, each transfer in one item only; "not the same" hides only those two and undo shows them again', async () => {
      const h = await hand(day(10));
      const [near, far] = [await bankPair(11, 11), await bankPair(14, 14)];
      expect(await doubles()).toEqual([[h.out, near.out]]);
      const step = await dismiss(h.out, near.out);
      expect(await dismiss(h.out, near.out)).toBe(step);
      expect(await doubles()).toEqual([[h.out, far.out]]);
      expect(await undo(step)).toBe(true);
      expect(await doubles()).toEqual([[h.out, near.out]]);
      const second = await hand(day(15));
      expect(await doubles()).toEqual([[second.out, far.out], [h.out, near.out]]);
      // Two entered by hand, one left from the bank: the one that was kept is not offered to another.
      const kept = await keepBank(second.out, far.out);
      const third = await hand(day(12));
      expect((await doubles())).toHaveLength(1);
      expect([[h.out, near.out], [third.out, near.out]]).toContainEqual((await doubles())[0]!);
      expect((await call('budget_duplicates_keep_bank_transfer', { budget_id: b, by_hand_out_id: third.out, bank_out_id: far.out })).status).toBe(404);
      expect(await undo(kept)).toBe(true);
      expect(await doubles()).toHaveLength(2);
    });

    test('a bank transfer whose rows took the place of others is not offered again; undo gives no category to a transfer inside the budget by then', async () => {
      const first = await hand(day(10));
      const [out, inn] = [await bank(conta, -50_000, day(10)), await bank(poupanca, 50_000, day(10))];
      await keep(first.out, out);
      await keep(first.inn, inn);
      await expectPair(out, inn);
      const second = await hand(day(12));
      await notOffered(second.out, out);
      // In place of a side the app created it is still the only one for a transfer entered by hand.
      await pool.query('UPDATE transactions SET reconciliation_transfer = true WHERE id = ANY($1::text[])', [[first.out, first.inn]]);
      expect(await doubles()).toEqual([[second.out, out]]);

      const h = await hand(day(20), { category_id: food }, 'Fundo');
      await pool.query('UPDATE accounts SET on_budget = true WHERE id = $1', [fundo]);
      const k = await bankPair(20, 20, {}, [conta, fundo]);
      const step = await keepBank(h.out, k.out);
      expect(await undo(step)).toBe(true);
      expect((await txn(h.out)).category_id).toBeNull();
    });

    test('off budget the bank row gets the category where it has none; undo takes back only that one; what is lost is named', async () => {
      const item = async () => {
        const [d, ...more] = await ok('budget_duplicates_doubles_list');
        expect(more).toEqual([]);
        return { category: d.loses_category_id, memo: d.loses_memo };
      };
      // The app links only rows of accounts inside the budget: this account left it since.
      const bankPairOff = async (over: { out?: Record<string, unknown> }, accounts: [string, string]) => {
        await pool.query('UPDATE accounts SET on_budget = true WHERE id = $1', [fundo]);
        const pair = await bankPair(10, 10, over, accounts);
        await pool.query('UPDATE accounts SET on_budget = false WHERE id = $1', [fundo]);
        return pair;
      };
      const category = async (id: string) => (await txn(id)).category_id;
      const clean = () => pool.query('DELETE FROM transactions WHERE budget_id = $1', [b]);
      for (const [own, lost, after] of [[null, null, food], [food, null, food], [rent, food, rent]] as const) {
        const h = await hand(day(10), { category_id: food }, 'Fundo');
        const k = await bankPairOff({ out: { category_id: own } }, [conta, fundo]);
        await pool.query('UPDATE transactions SET category_id = $2 WHERE id = $1', [k.out, own]);
        const before = await state();
        expect(await item()).toEqual({ category: lost, memo: false });
        const step = await keepBank(h.out, k.out);
        expect(await category(k.out)).toBe(after);
        expect(await undo(step)).toBe(true);
        expect(await state()).toEqual(before);
        await clean();
      }

      // Picked another one since; moved into another category since; the money-in side.
      const h = await hand(day(10), { category_id: food }, 'Fundo');
      const k = await bankPairOff({}, [conta, fundo]);
      let step = await keepBank(h.out, k.out);
      await pool.query('UPDATE transactions SET category_id = $2 WHERE id = $1', [k.out, rent]);
      expect(await undo(step)).toBe(true);
      expect([await category(h.out), await category(k.out)]).toEqual([food, rent]);
      await pool.query('UPDATE transactions SET category_id = NULL WHERE id = $1', [k.out]);
      step = await keepBank(h.out, k.out);
      expect((await call('budget_categories_delete', { budget_id: b, id: food })).status).toBe(409);
      await ok('budget_categories_delete', { id: food, destination_id: rent });
      expect(await undo(step)).toBe(true);
      expect([await category(h.out), await category(k.out)]).toEqual([rent, null]);
      await clean();
      const back = await hand(day(10), { category_id: rent, outflow: 0, inflow: 50_000 }, 'Fundo');
      const kBack = await bankPairOff({}, [fundo, conta]);
      const [item1] = await ok('budget_duplicates_doubles_list');
      expect(item1).toMatchObject({ by_hand: { in_transaction_id: back.out }, bank: { in_transaction_id: kBack.inn }, loses_category_id: null, loses_memo: false });
      step = await keepBank(item1.by_hand.out_transaction_id, kBack.out);
      expect(await category(kBack.inn)).toBe(rent);
      // Taken apart since, with the category still on it.
      await pool.query('UPDATE transactions SET transfer_account_id = NULL, transfer_transaction_id = NULL WHERE id = ANY($1::text[])', [[kBack.out, kBack.inn]]);
      expect(await undo(step)).toBe(true);
      expect([await category(back.out), await category(kBack.inn)]).toEqual([rent, null]);
      await clean();

      // A split bank row takes no category; the one of the hand row, deleted since, does not come back.
      const last = await hand(day(10), { category_id: rent }, 'Fundo');
      const split = await bankPairOff({}, [conta, fundo]);
      await pool.query('INSERT INTO subtransactions (transaction_id, budget_id, amount) VALUES ($1,$2,-50000)', [split.out, b]);
      expect(await item()).toEqual({ category: rent, memo: false });
      step = await keepBank(last.out, split.out);
      expect(await category(split.out)).toBeNull();
      await ok('budget_categories_delete', { id: rent });
      expect(await undo(step)).toBe(true);
      expect(await category(last.out)).toBeNull();
    });

    test('each bank row gets the memo and flag of its side where it has none; undo takes back only what was written (budget-j6tg)', async () => {
      const own = async (...ids: string[]) => Promise.all(ids.map(async (id) => (await pool.query('SELECT memo, flag_color FROM transactions WHERE id = $1', [id])).rows[0]));
      const clean = () => pool.query('DELETE FROM transactions WHERE budget_id = $1', [b]);
      for (const [outOver, innOver, after, loses] of [
        [{}, {}, [{ memo: 'aluguel', flag_color: 'red' }, { memo: 'aluguel', flag_color: 'blue' }], false],
        [{ memo: 'A' }, {}, [{ memo: 'A', flag_color: 'red' }, { memo: 'aluguel', flag_color: 'blue' }], true],
        [{ flag_color: 'green' }, { memo: 'B' }, [{ memo: 'aluguel', flag_color: 'green' }, { memo: 'B', flag_color: 'blue' }], true],
        [{ memo: 'aluguel' }, { memo: 'aluguel', flag_color: 'green' }, [{ memo: 'aluguel', flag_color: 'red' }, { memo: 'aluguel', flag_color: 'green' }], false],
      ] as const) {
        const h = await hand(day(10), { memo: 'aluguel', flag: 'red' });
        await pool.query(`UPDATE transactions SET flag_color = 'blue' WHERE id = $1`, [h.inn]);
        const k = await bankPair(10, 10, { out: outOver, inn: innOver });
        const before = await state();
        expect(await ok('budget_duplicates_doubles_list')).toMatchObject([{ loses_memo: loses }]);
        const step = await keepBank(h.out, k.out);
        expect(await own(k.out, k.inn)).toEqual([...after]);
        expect(await undo(step)).toBe(true);
        expect(await state()).toEqual(before);
        await clean();
      }
      // The person changes one thing on each since, and takes the two apart: that stays, the rest is taken back.
      const h = await hand(day(10), { memo: 'aluguel', flag: 'red' });
      await pool.query(`UPDATE transactions SET flag_color = 'blue' WHERE id = $1`, [h.inn]);
      const k = await bankPair(10, 10);
      const step = await keepBank(h.out, k.out);
      await ok('budget_transfers_unlink', { transaction_ids: [k.out, k.inn] });
      await pool.query(`UPDATE transactions SET memo = 'meu' WHERE id = $1`, [k.out]);
      await pool.query(`UPDATE transactions SET flag_color = 'green' WHERE id = $1`, [k.inn]);
      expect(await undo(step)).toBe(true);
      expect(await own(k.out, k.inn)).toEqual([{ memo: 'meu', flag_color: null }, { memo: null, flag_color: 'green' }]);
      expect(await own(h.out, h.inn)).toEqual([{ memo: 'aluguel', flag_color: 'red' }, { memo: 'aluguel', flag_color: 'blue' }]);
    });

    test('a single keep of the money-in side counts as kept too', async () => {
      const first = await hand(day(10));
      const inn = await bank(poupanca, 50_000, day(10));
      await keep(first.inn, inn);
      await ok('budget_transfers_unlink', { transaction_ids: [first.out, inn] });
      await pool.query('UPDATE transactions SET deleted = true WHERE id = $1', [first.out]);
      const out = await bank(conta, -50_000, day(10));
      await ok('budget_transfers_link', { links: [{ transaction_id: out, counterpart_id: inn }] });
      await notOffered((await hand(day(12))).out, out);
    });

    test('undo after the bank rows were unlinked still brings both rows back; not after one of them lost its account or was changed', async () => {
      const h = await hand(day(10));
      const k = await bankPair(10, 10);
      const step = await keepBank(h.out, k.out);
      await ok('budget_transfers_unlink', { transaction_ids: [k.out, k.inn] });
      expect(await undo(step)).toBe(true);
      await expectPair(h.out, h.inn);
      expect([await total(conta), await total(poupanca)]).toEqual([-100_000, 100_000]);

      await pool.query('DELETE FROM transactions WHERE budget_id = $1 AND id = ANY($2::text[])', [b, [k.out, k.inn]]);
      const k2 = await bankPair(10, 10);
      const again = await keepBank(h.out, k2.out);
      for (const [change, back] of [
        [`UPDATE accounts SET deleted = true WHERE id = '${poupanca}'`, `UPDATE accounts SET deleted = false WHERE id = '${poupanca}'`],
        [`UPDATE transactions SET amount = 40000 WHERE id = '${h.inn}'`, `UPDATE transactions SET amount = 50000 WHERE id = '${h.inn}'`],
        [`UPDATE transactions SET transfer_account_id = NULL WHERE id = '${h.out}'`, `UPDATE transactions SET transfer_account_id = '${poupanca}' WHERE id = '${h.out}'`],
        [`UPDATE transactions SET deleted = false WHERE id = '${h.out}'`, `UPDATE transactions SET deleted = true WHERE id = '${h.out}'`],
      ]) {
        await pool.query(change!);
        const before = await state();
        expect(await ok('budget_duplicates_undo', { step_id: again }), change).toEqual({ undone: false, reason: 'changed' });
        expect(await state()).toEqual(before);
        await pool.query(back!);
      }
      expect(await undo(again)).toBe(true);
      await expectPair(h.out, h.inn);
    });
  });
});
