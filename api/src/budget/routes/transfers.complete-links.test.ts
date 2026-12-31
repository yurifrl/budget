/**
 * Transfers written COMPLETE by every writer (budget-nq2f, transfers T3): repeat
 * rules and budget copies (fresh start). A complete transfer
 * is two live rows pointing at each other and at each other's account, each
 * with the peer account's transfer payee, no category between two on-budget
 * accounts; balances follow the ledger. DB-gated.
 */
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
import { ensureTransferPayee } from '../domain/transfer-payees';
import { newId } from '@shared/id';

const user: IdentityUser = { id: newId(), email: 'nq2f-complete@syscd.local', googleSub: null, role: 'user', status: 'active' };
const app = new Hono();
app.onError(httpOnError);
app.use('*', (c, next) => {
  c.set('user', user);
  return next();
});
app.route('/', budget);
const op = makeOpCaller(app, contracts);

const budgets: string[] = [];
const iso = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

async function newBudget(name: string) {
  const id = newId();
  budgets.push(id);
  await pool.query('INSERT INTO budgets (id, name, owner_user_id) VALUES ($1,$2,$3)', [id, name, user.id]);
  await pool.query('INSERT INTO budget_members (budget_id, user_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [id, user.id]);
  const group = newId();
  const category = newId();
  await pool.query('INSERT INTO category_groups (id, budget_id, name) VALUES ($1,$2,$3)', [group, id, 'G']);
  await pool.query('INSERT INTO categories (id, budget_id, group_id, name) VALUES ($1,$2,$3,$4)', [category, id, group, 'Gifts']);
  return { id, category };
}
async function account(b: string, name: string, over: { on_budget?: boolean; linked?: boolean } = {}) {
  const id = newId();
  await pool.query(
    `INSERT INTO accounts (id, budget_id, name, type, account_group, on_budget, direct_import_linked) VALUES ($1,$2,$3,'checking','CASH',$4,$5)`,
    [id, b, name, over.on_budget ?? true, over.linked ?? false],
  );
  await withTransaction(pool, (c) => ensureTransferPayee(c, b, id));
  return id;
}
const payeeOf = async (accountId: string) => (await pool.query('SELECT transfer_payee_id AS id FROM accounts WHERE id = $1', [accountId])).rows[0].id as string;
const nameOf = async (id: string | null) => (id ? ((await pool.query('SELECT name FROM payees WHERE id = $1', [id])).rows[0]?.name as string) : null);

interface Txn {
  id: string;
  account_id: string;
  amount: number;
  date: string;
  cleared: string;
  upcoming: boolean;
  deleted: boolean;
  payee_id: string | null;
  category_id: string | null;
  transfer_account_id: string | null;
  transfer_transaction_id: string | null;
  repeat_rule_id: string | null;
  import_id: string | null;
}
const txns = async (b: string, ...accounts: string[]): Promise<Txn[]> =>
  (
    await pool.query<Txn>(
      `SELECT id, account_id, amount::int AS amount, date::text AS date, cleared, upcoming, deleted, payee_id, category_id,
              transfer_account_id, transfer_transaction_id, repeat_rule_id, import_id
       FROM transactions WHERE budget_id = $1 AND ($2::text[] IS NULL OR account_id = ANY($2)) ORDER BY date, amount, id`,
      [b, accounts.length ? accounts : null],
    )
  ).rows;
const get = async (id: string): Promise<Txn> =>
  (
    await pool.query<Txn>(
      `SELECT id, account_id, amount::int AS amount, date::text AS date, cleared, upcoming, deleted, payee_id, category_id,
              transfer_account_id, transfer_transaction_id, repeat_rule_id, import_id FROM transactions WHERE id = $1`,
      [id],
    )
  ).rows[0]!;
const balances = async (id: string) => {
  const r = (await pool.query('SELECT cleared_balance AS c, uncleared_balance AS u FROM accounts WHERE id = $1', [id])).rows[0];
  return [Number(r.c), Number(r.u)];
};
async function expectLedgerConsistent(...ids: string[]) {
  for (const id of ids) {
    const fresh = (
      await pool.query(
        `SELECT COALESCE(SUM(amount) FILTER (WHERE cleared <> 'uncleared'), 0) AS c,
                COALESCE(SUM(amount) FILTER (WHERE cleared = 'uncleared'), 0) AS u
         FROM transactions WHERE account_id = $1 AND NOT deleted AND NOT upcoming`,
        [id],
      )
    ).rows[0];
    expect(await balances(id)).toEqual([Number(fresh.c), Number(fresh.u)]);
  }
}
/** Both legs point at each other and at each other's account, with the peer's transfer payee. */
async function expectComplete(a: Txn, b: Txn) {
  expect(a.transfer_transaction_id).toBe(b.id);
  expect(b.transfer_transaction_id).toBe(a.id);
  expect(a.transfer_account_id).toBe(b.account_id);
  expect(b.transfer_account_id).toBe(a.account_id);
  expect(a.amount).toBe(-b.amount);
  expect(a.payee_id).toBe(await payeeOf(b.account_id));
  expect(b.payee_id).toBe(await payeeOf(a.account_id));
}
const rawTxn = async (b: string, accountId: string, over: Record<string, unknown>) => {
  const r = {
    date: iso(-1),
    amount: -100_000,
    payee_id: null,
    category_id: null,
    cleared: 'cleared',
    transfer_account_id: null,
    transfer_transaction_id: null,
    import_id: null,
    upcoming: false,
    ...over,
  };
  return (
    await pool.query<{ id: string }>(
      `INSERT INTO transactions (budget_id, account_id, date, amount, payee_id, category_id, cleared, approved, repeat, deleted,
         transfer_account_id, transfer_transaction_id, import_id, upcoming)
       VALUES ($1,$2,$3,$4,$5,$6,$7,true,'never',false,$8,$9,$10,$11) RETURNING id`,
      [b, accountId, r.date, r.amount, r.payee_id, r.category_id, r.cleared, r.transfer_account_id, r.transfer_transaction_id, r.import_id, r.upcoming],
    )
  ).rows[0]!.id;
};

beforeAll(async () => {
  if (!dbReady) return;
  await pool.query(`INSERT INTO users (id, google_sub, email, role, status) VALUES ($1,$2,$3,'user','active')`, [user.id, user.id, user.email]);
});
afterAll(async () => {
  if (!dbReady) return;
  await pool.query('DELETE FROM budgets WHERE id = ANY($1)', [budgets]);
  await pool.query('DELETE FROM users WHERE id = $1', [user.id]);
});

const generate = (b: string) => op('budget_repeat_rules_generate', { budget_id: b });

describe.skipIf(!dbReady)('repeat rules: pending occurrences stay as they are, the pair is written when they become real', () => {
  const makeRule = (b: string, accountId: string, payee: string, cat: string | null, days: number, outflow = 100_000) =>
    op('budget_repeat_rules_create', {
      budget_id: b,
      account_id: accountId,
      payee,
      category_id: cat,
      memo: 'rent',
      outflow,
      inflow: 0,
      frequency: 'monthly',
      next_due_date: iso(days),
    });
  /** Make the occurrences due `days` ago-or-today so the next generation flips them. */
  const dueNow = (b: string, from: string) =>
    pool.query('UPDATE transactions SET date = $2::date, occurrence_date = $2::date WHERE budget_id = $1 AND date = $3::date AND upcoming', [b, iso(0), from]);

  test('pending occurrences are single rows as on main (no mirror, no pointers, no balance); when one becomes real it is a complete transfer, a leg to an off-budget account keeps its category', async () => {
    const { id: b, category } = await newBudget('nq2f-repeat');
    const rent = await account(b, 'Rent Home');
    const savings = await account(b, 'Rent Savings');
    const house = await account(b, 'Rent House', { on_budget: false });
    expect((await makeRule(b, rent, 'Transfer : Rent Savings', category, 1)).status).toBe(201);
    expect((await makeRule(b, rent, 'Transfer : Rent House', category, 1)).status).toBe(201);

    const pending = await txns(b);
    expect(pending.length).toBeGreaterThanOrEqual(6);
    for (const t of pending) {
      expect(t).toMatchObject({ upcoming: true, account_id: rent, transfer_account_id: null, transfer_transaction_id: null });
      expect(t.category_id).toBe(category); // exactly as main writes it
    }
    for (const id of [rent, savings, house]) expect(await balances(id)).toEqual([0, 0]);
    expect((await generate(b)).json).toMatchObject({ created: 0 }); // idempotent

    await dueNow(b, iso(1));
    expect((await generate(b)).json).toMatchObject({ flipped: 2 });
    const real = (await txns(b)).filter((t) => !t.upcoming);
    expect(real).toHaveLength(4); // 2 legs + 2 mirrors
    const toSavings = real.find((t) => t.account_id === rent && t.transfer_account_id === savings)!;
    const toHouse = real.find((t) => t.account_id === rent && t.transfer_account_id === house)!;
    await expectComplete(toSavings, await get(toSavings.transfer_transaction_id!));
    expect(toSavings.category_id).toBeNull();
    await expectComplete(toHouse, await get(toHouse.transfer_transaction_id!));
    expect(toHouse.category_id).toBe(category); // off-budget peer: keeps its category
    expect(await balances(rent)).toEqual([0, -200_000]);
    expect(await balances(savings)).toEqual([0, 100_000]);
    expect(await balances(house)).toEqual([0, 100_000]);
    await expectLedgerConsistent(rent, savings, house);
    // The still-pending future occurrences have no mirror.
    expect((await txns(b)).filter((t) => t.upcoming).every((t) => t.transfer_transaction_id === null)).toBe(true);
    // Idempotent: nothing more to flip, no second mirror.
    expect((await generate(b)).json).toMatchObject({ flipped: 0 });
    expect((await txns(b)).filter((t) => !t.upcoming)).toHaveLength(4);
  });

  test('editing a pending transfer occurrence makes it real and writes its mirror; the ordinary balance rules of the detach hold', async () => {
    const { id: b } = await newBudget('nq2f-repeat-edit');
    const home = await account(b, 'Edit Home');
    const peer = await account(b, 'Edit Peer');
    const rule = (await makeRule(b, home, 'Transfer : Edit Peer', null, 2, 50_000)).json.id as string;
    const [first] = (await txns(b, home)).filter((t) => t.repeat_rule_id === rule);
    expect(first!.transfer_transaction_id).toBeNull();
    expect((await txns(b, peer))).toHaveLength(0);
    expect((await op('budget_transactions_update', { id: first!.id, budget_id: b, patch: { memo: 'edited' } })).status).toBe(204);
    const leg = await get(first!.id);
    expect(leg).toMatchObject({ upcoming: false, repeat_rule_id: null });
    const mirror = await get(leg.transfer_transaction_id!);
    await expectComplete(leg, mirror);
    expect(mirror).toMatchObject({ upcoming: false, repeat_rule_id: null, account_id: peer });
    expect(await balances(home)).toEqual([0, -50_000]);
    expect(await balances(peer)).toEqual([0, 50_000]);
    await expectLedgerConsistent(home, peer);
  });

  test('a transfer payee whose account cannot receive the transfer flips as on main: no mirror, nothing fails', async () => {
    const { id: b } = await newBudget('nq2f-repeat-closed');
    const home = await account(b, 'Closed Home');
    const gone = await account(b, 'Closed Peer');
    expect((await makeRule(b, home, 'Transfer : Closed Peer', null, 1, 10_000)).status).toBe(201);
    await pool.query('UPDATE accounts SET closed = true WHERE id = $1', [gone]);
    await dueNow(b, iso(1));
    expect((await generate(b)).json).toMatchObject({ flipped: 1 });
    expect((await txns(b, gone))).toHaveLength(0);
    const flipped = (await txns(b, home)).filter((t) => !t.upcoming);
    expect(flipped).toHaveLength(1);
    expect(flipped[0]!.transfer_transaction_id).toBeNull();
    expect(await balances(home)).toEqual([0, -10_000]);
  });
});

describe.skipIf(!dbReady)('a budget copy (fresh start) behaves as on main', () => {
  test('rows and balances are copied as main copies them: unlinked accounts start at 0, no leg is invented in them, a pair with both sides carried stays one', async () => {
    const { id: b, category } = await newBudget('nq2f-copy');
    const a1 = await account(b, 'Copy Linked A', { linked: true });
    const a2 = await account(b, 'Copy Linked B', { linked: true });
    const c = await account(b, 'Copy Unlinked C');
    const payee = { a1: await payeeOf(a1), a2: await payeeOf(a2), c: await payeeOf(c) };
    await pool.query('UPDATE accounts SET cleared_balance = -900000 WHERE id = $1', [a1]);
    await pool.query('UPDATE accounts SET cleared_balance = 900000 WHERE id = $1', [a2]);
    // A1 -> A2 (a complete pair), A1 -> C (C is not carried), three of 100000 from A1 to C, C spent 250000.
    const x1 = await rawTxn(b, a1, { amount: -300_000, payee_id: payee.a2, transfer_account_id: a2 });
    const x2 = await rawTxn(b, a2, { amount: 300_000, payee_id: payee.a1, transfer_account_id: a1, transfer_transaction_id: x1 });
    await pool.query('UPDATE transactions SET transfer_transaction_id = $2 WHERE id = $1', [x1, x2]);
    for (let k = 0; k < 3; k++) {
      const y1 = await rawTxn(b, a1, { amount: -100_000, payee_id: payee.c, transfer_account_id: c, date: iso(-10 - k) });
      const y2 = await rawTxn(b, c, { amount: 100_000, payee_id: payee.a1, transfer_account_id: a1, transfer_transaction_id: y1, date: iso(-10 - k) });
      await pool.query('UPDATE transactions SET transfer_transaction_id = $2 WHERE id = $1', [y1, y2]);
    }
    await rawTxn(b, c, { amount: -250_000, payee_id: null, date: iso(-5) });
    await pool.query('UPDATE transactions SET category_id = $2 WHERE id = $1', [x1, category]);
    await pool.query('UPDATE accounts SET cleared_balance = 50000 WHERE id = $1', [c]);

    const res = await op('budget_fresh_start', { budget_id: b });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    const nb = res.json.created.id as string;
    budgets.push(nb);
    const accounts = (await pool.query('SELECT name, cleared_balance::int AS c, uncleared_balance::int AS u FROM accounts WHERE budget_id = $1 ORDER BY name', [nb])).rows;
    // Linked accounts keep their balance, the unlinked one starts at 0: main's rule.
    expect(accounts).toEqual([
      { name: 'Copy Linked A', c: -900_000, u: 0 },
      { name: 'Copy Linked B', c: 900_000, u: 0 },
      { name: 'Copy Unlinked C', c: 0, u: 0 },
    ]);
    const newC = (await pool.query('SELECT id FROM accounts WHERE budget_id = $1 AND name = $2', [nb, 'Copy Unlinked C'])).rows[0].id as string;
    expect(await txns(nb, newC)).toEqual([]); // no other leg is copied into it
    const rows = await txns(nb);
    expect(rows).toHaveLength(5); // the carried accounts' rows only (1 + 3 + 1 of A1/A2)
    // The pair of the two carried accounts points at each other; a side whose other side is not carried points at no row.
    const pair = rows.filter((r) => Math.abs(r.amount) === 300_000);
    await expectComplete(pair[0]!, pair[1]!);
    for (const r of rows.filter((x) => !pair.includes(x))) expect(r.transfer_transaction_id).toBeNull();
    expect(rows.filter((r) => r.transfer_account_id !== null)).toHaveLength(5);
    expect(rows.find((r) => r.amount === -300_000)!.category_id).not.toBeNull();
  });
});

describe.skipIf(!dbReady)('a budget copy keeps transfers paired (budget-to4s)', () => {
  const ok = async (name: string, input: Record<string, unknown>) => {
    const res = await op(name, input);
    expect(res.status, `${name} ${JSON.stringify(res.json)}`).toBeLessThan(300);
    return res.json;
  };
  const payee = async (b: string, name: string) => (await pool.query('INSERT INTO payees (budget_id, name) VALUES ($1, $2) RETURNING id', [b, name])).rows[0].id as string;
  /** A row as an import leaves it, known by its import id in the budget and in its copy. */
  const imported = async (b: string, accountId: string, importId: string, amount: number, over: Record<string, unknown> = {}) => {
    const id = await rawTxn(b, accountId, { amount, import_id: importId, ...over });
    await pool.query('UPDATE accounts SET cleared_balance = cleared_balance + $2 WHERE id = $1', [accountId, amount]);
    return id;
  };
  const freshStart = async (b: string) => {
    const nb = (await ok('budget_fresh_start', { budget_id: b })).created.id as string;
    budgets.push(nb);
    return nb;
  };
  const row = async (b: string, importId: string): Promise<Txn> =>
    get((await pool.query('SELECT id FROM transactions WHERE budget_id = $1 AND import_id = $2', [b, importId])).rows[0].id as string);
  const accountIn = async (b: string, name: string) => (await pool.query('SELECT id FROM accounts WHERE budget_id = $1 AND name = $2', [b, name])).rows[0].id as string;
  const categoryName = async (id: string | null) => (id ? ((await pool.query('SELECT name FROM categories WHERE id = $1', [id])).rows[0].name as string) : null);
  const linkRecords = async (b: string) =>
    (
      await pool.query(
        `SELECT t.import_id, o.import_id AS peer, l.method, l.created_mirror, l.prev_blocked, l.created_at, p.name AS payee, c.name AS category, h.name AS hint
           FROM transfer_links l JOIN transactions t ON t.id = l.transaction_id LEFT JOIN transactions o ON o.id = l.peer_transaction_id AND o.budget_id = l.budget_id
           LEFT JOIN payees p ON p.id = l.prev_payee_id AND p.budget_id = l.budget_id LEFT JOIN categories c ON c.id = l.prev_category_id AND c.budget_id = l.budget_id
           LEFT JOIN accounts h ON h.id = l.prev_hint_account_id AND h.budget_id = l.budget_id
          WHERE l.budget_id = $1 ORDER BY t.import_id NULLS LAST`,
        [b],
      )
    ).rows;
  const marks = async (b: string) =>
    (await pool.query('SELECT t.import_id, m.state FROM transfer_marks m JOIN transactions t ON t.id = m.transaction_id WHERE m.budget_id = $1 ORDER BY 1', [b])).rows;
  /** Nothing in the budget names a row that is not a live row of it, and every pointer is answered. */
  const expectNoDangling = async (b: string) => {
    const { rows } = await pool.query(
      `SELECT t.id FROM transactions t LEFT JOIN transactions o ON o.id = t.transfer_transaction_id AND o.budget_id = t.budget_id AND NOT o.deleted AND o.transfer_transaction_id = t.id
        WHERE t.budget_id = $1 AND t.transfer_transaction_id IS NOT NULL AND o.id IS NULL
       UNION ALL
       SELECT l.transaction_id FROM transfer_links l LEFT JOIN transactions t ON t.id = l.transaction_id AND t.budget_id = l.budget_id AND t.transfer_transaction_id = l.peer_transaction_id
        WHERE l.budget_id = $1 AND t.id IS NULL
       UNION ALL
       SELECT x.transaction_id FROM transfer_assignment_rows x LEFT JOIN transactions t ON t.id = x.counterpart_id AND t.budget_id = x.budget_id
        WHERE x.budget_id = $1 AND x.counterpart_id IS NOT NULL AND t.id IS NULL`,
      [b],
    );
    expect(rows).toEqual([]);
  };
  /** What the plan reads of these accounts' rows: spending by month and category, and money moved between accounts. */
  const planFigures = async (b: string, names: string[]) =>
    (
      await pool.query(
        `SELECT to_char(t.date, 'YYYY-MM') AS month, a.name AS account, c.name AS category, ta.name AS transfer, sum(t.amount)::int AS amount
           FROM transactions t JOIN accounts a ON a.id = t.account_id LEFT JOIN categories c ON c.id = t.category_id LEFT JOIN accounts ta ON ta.id = t.transfer_account_id
          WHERE t.budget_id = $1 AND a.name = ANY($2) AND NOT t.deleted AND NOT t.upcoming GROUP BY 1, 2, 3, 4 ORDER BY 1, 2, 3, 4`,
        [b, names],
      )
    ).rows;

  test('both accounts linked: the pair, its record and the figures are the old ones, and unlinking restores what each row was', async () => {
    const { id: b, category } = await newBudget('to4s-both');
    const [a, c] = [await account(b, 'Conta', { linked: true }), await account(b, 'Poupança', { linked: true })];
    const [first, merged, kept] = [await payee(b, 'Pix enviado'), await payee(b, 'Pix recebido'), await payee(b, 'Pix')];
    const out = await imported(b, a, 'out', -300_000, { payee_id: first, category_id: category });
    const into = await imported(b, c, 'in', 300_000, { payee_id: merged });
    await imported(b, a, 'food', -50_000, { category_id: category, date: iso(-40) });
    await pool.query('INSERT INTO transfer_hints (transaction_id, budget_id, account_id) VALUES ($1, $2, $3)', [into, b, a]);
    await ok('budget_transfers_link', { budget_id: b, links: [{ transaction_id: out, counterpart_id: into }] });
    // The payee the link replaced is merged since: the copy has no merges, so it must name the payee that was kept.
    await ok('budget_payees_merge', { id: merged, budget_id: b, target_id: kept });
    const before = { records: await linkRecords(b), figures: await planFigures(b, ['Conta', 'Poupança']), rows: await txns(b) };
    expect(before.records).toMatchObject([{ import_id: 'in', peer: 'out', hint: 'Conta' }, { import_id: 'out', peer: 'in', payee: 'Pix enviado', category: 'Gifts' }]);

    const nb = await freshStart(b);
    await expectComplete(await row(nb, 'out'), await row(nb, 'in'));
    await expectNoDangling(nb);
    expect(await linkRecords(nb)).toEqual(before.records.map((r) => (r.import_id === 'in' ? { ...r, payee: 'Pix' } : r)));
    expect(await planFigures(nb, ['Conta', 'Poupança'])).toEqual(before.figures);
    for (const [name, id] of [['Conta', a], ['Poupança', c]] as const) expect(await balances(await accountIn(nb, name))).toEqual(await balances(id));

    expect(await ok('budget_transfers_unlink', { budget_id: nb, transaction_ids: [(await row(nb, 'out')).id] })).toEqual({ unlinked: 1 });
    const [o, i] = [await row(nb, 'out'), await row(nb, 'in')];
    expect([await nameOf(o.payee_id), await categoryName(o.category_id), o.transfer_account_id, o.transfer_transaction_id]).toEqual(['Pix enviado', 'Gifts', null, null]);
    expect([await nameOf(i.payee_id), i.category_id, i.transfer_account_id, i.transfer_transaction_id]).toEqual(['Pix', null, null, null]);
    expect(await marks(nb)).toEqual([{ import_id: 'in', state: 'manual' }, { import_id: 'out', state: 'manual' }]);
    expect({ records: await linkRecords(b), figures: await planFigures(b, ['Conta', 'Poupança']), rows: await txns(b) }).toEqual(before);
  });

  test('a side the app created goes along; deleting the bank row in the copy takes it out again', async () => {
    const { id: b } = await newBudget('to4s-mirror');
    const [a, c] = [await account(b, 'Conta', { linked: true }), await account(b, 'Carteira', { linked: true })];
    const out = await imported(b, a, 'out', -80_000);
    await ok('budget_transfers_link', { budget_id: b, links: [{ transaction_id: out, account_id: c }] });
    expect(await balances(c)).toEqual([80_000, 0]);
    const nb = await freshStart(b);
    const [na, nc] = [await accountIn(nb, 'Conta'), await accountIn(nb, 'Carteira')];
    await expectComplete(await row(nb, 'out'), (await txns(nb, nc))[0]!);
    await expectNoDangling(nb);
    await ok('budget_transactions_delete', { id: (await row(nb, 'out')).id, budget_id: nb });
    expect((await txns(nb)).every((t) => t.deleted)).toBe(true);
    expect([await balances(na), await balances(nc)]).toEqual([[0, 0], [0, 0]]);
    await expectLedgerConsistent(na, nc);
  });

  test('a side the app created is still offered as a possible duplicate when the row of the bank arrives in the copy (budget-3ghx)', async () => {
    const { id: b } = await newBudget('3ghx-created');
    const [a, c] = [await account(b, 'Conta', { linked: true }), await account(b, 'Carteira', { linked: true })];
    const out = await imported(b, a, 'out', -80_000);
    await ok('budget_transfers_link', { budget_id: b, links: [{ transaction_id: out, account_id: c }] });
    const nb = await freshStart(b);
    const nc = await accountIn(nb, 'Carteira');
    const created = (await txns(nb, nc))[0]!.id;
    const bank = await imported(nb, nc, 'in', 80_000);
    expect(await ok('budget_duplicates_list', { budget_id: nb })).toMatchObject([{ reconciliation: { transaction_id: created }, bank: { transaction_id: bank } }]);
    expect(await balances(nc)).toEqual([160_000, 0]);

    const { step_id } = await ok('budget_duplicates_keep_bank_row', { budget_id: nb, reconciliation_id: created, bank_transaction_id: bank });
    await expectComplete(await row(nb, 'out'), await row(nb, 'in'));
    expect([await balances(nc), await ok('budget_duplicates_list', { budget_id: nb })]).toEqual([[80_000, 0], []]);
    expect(await ok('budget_duplicates_undo', { budget_id: nb, step_id })).toEqual({ undone: true, reason: null });
    await expectComplete(await row(nb, 'out'), await get(created));
  });

  test('two rows the person said are not the same stay answered in the copy, also the next one; an answer taken back is asked again (budget-3ghx)', async () => {
    const { id: b } = await newBudget('3ghx-dismissed');
    const [a, c] = [await account(b, 'Conta', { linked: true }), await account(b, 'Carteira', { linked: true })];
    const out = await imported(b, a, 'out', -80_000);
    await ok('budget_transfers_link', { budget_id: b, links: [{ transaction_id: out, account_id: c }] });
    const created = (await txns(b, c))[0]!.id;
    const [no, back] = [await imported(b, c, 'no', 80_000), await imported(b, c, 'back', 80_000)];
    const answer = async (bank: string) => (await ok('budget_duplicates_dismiss', { budget_id: b, reconciliation_id: created, bank_transaction_id: bank })).step_id as string;
    await answer(no);
    await ok('budget_duplicates_undo', { budget_id: b, step_id: await answer(back) });

    const first = await freshStart(b);
    const second = await freshStart(first);
    for (const nb of [first, second]) {
      const listed = await ok('budget_duplicates_list', { budget_id: nb });
      expect(listed.map((d: { bank: { transaction_id: string } }) => d.bank.transaction_id)).toEqual([(await row(nb, 'back')).id]);
    }
    // The answer names rows of the copy, and the archive keeps its own.
    const { rows } = await pool.query(
      `SELECT d.budget_id, r.budget_id AS r, k.budget_id AS k, k.import_id, o.budget_id AS o, o.import_id AS other FROM duplicate_steps d JOIN transactions r ON r.id = d.reconciliation_id
         JOIN transactions k ON k.id = d.bank_transaction_id JOIN transactions o ON o.id = d.other_transaction_id WHERE d.budget_id = ANY($1) AND d.undone_at IS NULL`,
      [[b, first, second]],
    );
    expect(rows).toHaveLength(3);
    for (const r of rows) expect(r).toEqual({ budget_id: r.budget_id, r: r.budget_id, k: r.budget_id, import_id: 'no', o: r.budget_id, other: 'out' });
  });

  /** A copy where Carteira has a created side (80000) that waits for Conta, which was not carried, and the bank's own row (`in`) next to it. */
  const createdWaits = async (name: string) => {
    const { id: b } = await newBudget(name);
    const [a, c] = [await account(b, 'Conta'), await account(b, 'Carteira', { linked: true })];
    const out = await imported(b, a, 'out', -80_000);
    await ok('budget_transfers_link', { budget_id: b, links: [{ transaction_id: out, account_id: c }] });
    const nb = await freshStart(b);
    const [conta, carteira] = [await accountIn(nb, 'Conta'), await accountIn(nb, 'Carteira')];
    const created = (await txns(nb, carteira))[0]!;
    expect(created).toMatchObject({ transfer_account_id: conta, transfer_transaction_id: null, deleted: false });
    const gifts = (await pool.query('SELECT id FROM categories WHERE budget_id = $1 AND name = $2', [nb, 'Gifts'])).rows[0].id as string;
    const bank = await get(await imported(nb, carteira, 'in', 80_000, { payee_id: await payee(nb, 'Pix recebido'), category_id: gifts }));
    const listed = () => ok('budget_duplicates_list', { budget_id: nb });
    const keep = async () => (await ok('budget_duplicates_keep_bank_row', { budget_id: nb, reconciliation_id: created.id, bank_transaction_id: bank.id })).step_id as string;
    const undo = (step_id: string) => ok('budget_duplicates_undo', { budget_id: nb, step_id });
    const match = () => withTransaction(pool, (client) => linkTransfers(client, nb));
    return { nb, conta, carteira, created, bank, gifts, listed, keep, undo, match };
  };

  test('a created side whose other side was not carried: the bank row waits in its place, undo puts both back (budget-slpx)', async () => {
    const s = await createdWaits('slpx-keep');
    expect(await s.listed()).toMatchObject([{ reconciliation: { transaction_id: s.created.id }, bank: { transaction_id: s.bank.id }, other_account_id: s.conta }]);
    expect(await balances(s.carteira)).toEqual([160_000, 0]);
    const step = await s.keep();
    expect(await get(s.bank.id)).toMatchObject({ transfer_account_id: s.conta, transfer_transaction_id: null, category_id: null, payee_id: await payeeOf(s.conta), deleted: false });
    expect(await get(s.created.id)).toMatchObject({ deleted: true });
    expect([await balances(s.carteira), await balances(s.conta), await s.listed()]).toEqual([[80_000, 0], [0, 0], []]);
    await expectLedgerConsistent(s.conta, s.carteira);

    expect(await s.undo(step)).toEqual({ undone: true, reason: null });
    expect([await get(s.bank.id), await get(s.created.id), await balances(s.carteira)]).toEqual([s.bank, s.created, [160_000, 0]]);
    expect(await s.listed()).toHaveLength(1);
    expect(await marks(s.nb)).toEqual([]);

    // The other side arrives: linked as it would have been to the created row, and the step can no longer be taken back.
    const again = await s.keep();
    await imported(s.nb, s.conta, 'out2', -80_000);
    expect(await s.match()).toBe(1);
    await expectComplete(await get(s.bank.id), await row(s.nb, 'out2'));
    expect(await s.undo(again)).toEqual({ undone: false, reason: 'changed' });
    await expectComplete(await get(s.bank.id), await row(s.nb, 'out2'));
    await expectNoDangling(s.nb);
  });

  test('a created side that waits for the person hands that on to the bank row; "not the same" hides the pair (budget-slpx)', async () => {
    const s = await createdWaits('slpx-manual');
    await pool.query(`INSERT INTO transfer_marks (transaction_id, budget_id, state) VALUES ($1, $2, 'manual')`, [s.created.id, s.nb]);
    const step = (await ok('budget_duplicates_dismiss', { budget_id: s.nb, reconciliation_id: s.created.id, bank_transaction_id: s.bank.id })).step_id as string;
    expect(await s.listed()).toEqual([]);
    await s.undo(step);
    await s.keep();
    const out = await imported(s.nb, s.conta, 'out2', -80_000);
    expect(await s.match()).toBe(0);
    expect(await get(s.bank.id)).toMatchObject({ transfer_account_id: s.conta, transfer_transaction_id: null });
    expect(JSON.stringify(await ok('budget_transfer_suggestions_list', { budget_id: s.nb }))).toContain(out);
  });

  test('a created side marked "not a transfer" hands that on: the bank row is neither linked nor offered (budget-slpx)', async () => {
    const s = await createdWaits('slpx-dismissed');
    const mark = (id: string, state: 'dismissed' | null) => ok('budget_transfers_mark', { budget_id: s.nb, transaction_ids: [id], state });
    // The person was asked about the created side first: that is what is left when "not a transfer" is taken back.
    await pool.query(`INSERT INTO transfer_marks (transaction_id, budget_id, state) VALUES ($1, $2, 'manual')`, [s.created.id, s.nb]);
    await mark(s.created.id, 'dismissed');
    const before = await marks(s.nb);
    const step = await s.keep();
    const out = await imported(s.nb, s.conta, 'out2', -80_000);
    expect(await s.match()).toBe(0);
    expect(await get(s.bank.id)).toMatchObject({ transfer_account_id: s.conta, transfer_transaction_id: null });
    const suggested = async () => JSON.stringify(await ok('budget_transfer_suggestions_list', { budget_id: s.nb }));
    expect(await suggested()).not.toContain(out);
    expect(await s.undo(step)).toEqual({ undone: true, reason: null });
    expect(await marks(s.nb)).toEqual(before);

    await s.keep();
    await mark(s.bank.id, null);
    expect(await s.match()).toBe(0);
    expect(await suggested()).toContain(out);
  });

  test('undo after keep: the created side gets a live payee when its other account was deleted since (budget-slpx)', async () => {
    const s = await createdWaits('slpx-account-gone');
    const step = await s.keep();
    await pool.query('UPDATE accounts SET closed = true WHERE id = $1', [s.conta]);
    await ok('budget_accounts_delete', { budget_id: s.nb, id: s.conta });
    const plain = (await get(s.bank.id)).payee_id;
    expect(await s.undo(step)).toEqual({ undone: true, reason: null });
    expect(await get(s.created.id)).toMatchObject({ payee_id: plain, deleted: false });
    expect((await pool.query('SELECT deleted FROM payees WHERE id = $1', [plain])).rows).toEqual([{ deleted: false }]);
    expect(await get(s.bank.id)).toEqual(s.bank);
  });

  test('a bank row that waits for an account outside the budget keeps its category (budget-slpx)', async () => {
    const s = await createdWaits('slpx-off');
    // Taken out of the budget since the side was created.
    await pool.query('UPDATE accounts SET on_budget = false WHERE id = $1', [s.conta]);
    const step = await s.keep();
    expect(await get(s.bank.id)).toMatchObject({ transfer_account_id: s.conta, transfer_transaction_id: null, category_id: s.gifts });
    // Undo leaves a category the person picked since.
    const picked = (await pool.query(`INSERT INTO categories (budget_id, group_id, name) SELECT budget_id, group_id, 'Picked' FROM categories WHERE id = $1 RETURNING id`, [s.gifts])).rows[0].id as string;
    await pool.query('UPDATE transactions SET category_id = $2 WHERE id = $1', [s.bank.id, picked]);
    expect(await s.undo(step)).toEqual({ undone: true, reason: null });
    expect(await get(s.bank.id)).toEqual({ ...s.bank, category_id: picked });
  });

  test('a side dated later is carried with its other side, so neither linked account loses money', async () => {
    const { id: b } = await newBudget('to4s-later');
    const [a, c] = [await account(b, 'Conta', { linked: true }), await account(b, 'Carteira', { linked: true })];
    const today = await imported(b, a, 'today', -80_000, { payee_id: await payeeOf(c), transfer_account_id: c, date: iso(0) });
    const later = await rawTxn(b, c, { amount: 80_000, payee_id: await payeeOf(a), transfer_account_id: a, transfer_transaction_id: today, date: iso(3), cleared: 'uncleared' });
    await pool.query('UPDATE transactions SET transfer_transaction_id = $2 WHERE id = $1', [today, later]);
    // By hand and later, on its own or as a pair: not carried, and out of the balance.
    await rawTxn(b, c, { amount: -5_000, date: iso(3), cleared: 'uncleared' });
    await pool.query('UPDATE accounts SET uncleared_balance = 75000 WHERE id = $1', [c]);
    const nb = await freshStart(b);
    const [na, nc] = [await accountIn(nb, 'Conta'), await accountIn(nb, 'Carteira')];
    await expectComplete(await row(nb, 'today'), (await txns(nb, nc))[0]!);
    expect([await balances(na), await balances(nc)]).toEqual([[-80_000, 0], [0, 80_000]]);
    await expectLedgerConsistent(na, nc);
  });

  test('one account not linked, open or closed: the side carried is still a transfer to it, with no link to a missing row', async () => {
    const { id: b, category } = await newBudget('to4s-one-side');
    const a = await account(b, 'Conta', { linked: true });
    const [open, closed, closedLinked] = [await account(b, 'Dinheiro'), await account(b, 'Antiga'), await account(b, 'Encerrada', { linked: true })];
    for (const [id, other, amount] of [['open', open, -10_000], ['closed', closed, -20_000], ['closed-linked', closedLinked, -30_000]] as const) {
      const out = await imported(b, a, `out-${id}`, amount, { category_id: category });
      const into = await imported(b, other, `in-${id}`, -amount);
      await ok('budget_transfers_link', { budget_id: b, links: [{ transaction_id: out, counterpart_id: into }] });
    }
    // A bank row whose bank account is not known: its account is not linked, so the copy carries it as deleted.
    await pool.query(
      `INSERT INTO connection_transactions (transaction_id, budget_id, provider, external_transaction_id) SELECT id, budget_id, 'pluggy', import_id FROM transactions WHERE budget_id = $1 AND import_id = 'in-closed'`,
      [b],
    );
    await pool.query('UPDATE accounts SET closed = true WHERE id = ANY($1)', [[closed, closedLinked]]);
    const figures = await planFigures(b, ['Conta', 'Encerrada']);

    const nb = await freshStart(b);
    await expectNoDangling(nb);
    // Two carried sides stay a pair, also with a closed account.
    await expectComplete(await row(nb, 'out-closed-linked'), await row(nb, 'in-closed-linked'));
    expect((await linkRecords(nb)).map((r) => r.import_id)).toEqual(['in-closed-linked', 'out-closed-linked']);
    // One carried side: same amount, payee and account, no category, no other side. The plan reads it as it did.
    for (const [id, name] of [['out-open', 'Dinheiro'], ['out-closed', 'Antiga']] as const) {
      const other = await accountIn(nb, name);
      expect(await row(nb, id)).toMatchObject({ transfer_account_id: other, transfer_transaction_id: null, category_id: null, payee_id: await payeeOf(other) });
      expect([(await txns(nb, other)).filter((t) => !t.deleted), await balances(other)]).toEqual([[], [0, 0]]);
    }
    expect(await planFigures(nb, ['Conta', 'Encerrada'])).toEqual(figures);
    expect(await row(nb, 'in-closed')).toMatchObject({ deleted: true, transfer_transaction_id: null });
    const conta = await accountIn(nb, 'Conta');
    expect(await balances(conta)).toEqual([-60_000, 0]);

    // It can be changed and deleted like any row, and nothing appears in the other account.
    const id = (await row(nb, 'out-open')).id;
    expect(await ok('budget_transfers_unlink', { budget_id: nb, transaction_ids: [id] })).toEqual({ unlinked: 0 });
    await ok('budget_transactions_update', { id, budget_id: nb, patch: { memo: 'saque' } });
    await ok('budget_transactions_delete', { id, budget_id: nb });
    expect(await txns(nb, await accountIn(nb, 'Dinheiro'))).toEqual([]);
    expect(await balances(conta)).toEqual([-50_000, 0]);
  });

  /** A copy whose account Conta has a transfer (-10000, `out`) to Poupança, which was not carried; Poupança is open in the copy and gets rows. */
  const oneSided = async (name: string) => {
    const { id: b } = await newBudget(name);
    const [a, c] = [await account(b, 'Conta', { linked: true }), await account(b, 'Poupança')];
    const out = await imported(b, a, 'out', -10_000, { payee_id: await payee(b, 'Pix enviado') });
    const into = await imported(b, c, 'old-in', 10_000);
    await ok('budget_transfers_link', { budget_id: b, links: [{ transaction_id: out, counterpart_id: into }] });
    const nb = await freshStart(b);
    const [conta, poupanca] = [await accountIn(nb, 'Conta'), await accountIn(nb, 'Poupança')];
    const arrives = async (id = 'in', amount = 10_000, over: Record<string, unknown> = {}, accountId = poupanca) => get(await imported(nb, accountId, id, amount, over));
    const match = () => withTransaction(pool, (client) => linkTransfers(client, nb));
    /** One pair, no row added, and the money counted once on each side. */
    const expectOnePair = async (inId = 'in') => {
      await expectComplete(await row(nb, 'out'), await row(nb, inId));
      expect([(await txns(nb, conta)).filter((t) => !t.deleted), await balances(conta)]).toMatchObject([[{ import_id: 'out' }], [-10_000, 0]]);
      await expectLedgerConsistent(conta, poupanca);
      await expectNoDangling(nb);
    };
    const waiting = { transfer_account_id: poupanca, transfer_transaction_id: null, category_id: null, payee_id: await payeeOf(poupanca) };
    return { nb, conta, poupanca, arrives, match, expectOnePair, waiting, suggestions: () => ok('budget_transfer_suggestions_list', { budget_id: nb }) };
  };

  test('the other side that arrives later is paired with the row that waited for it, and taking that back leaves each as it was', async () => {
    const { nb, poupanca, arrives, match, expectOnePair, waiting, suggestions } = await oneSided('hl7l-arrives');
    // Alone it is no question for the person: nothing is offered.
    expect([await match(), await suggestions(), await ok('budget_transfer_payees_list', { budget_id: nb })]).toEqual([0, [], []]);
    const arrived = await arrives();
    expect(await suggestions()).toMatchObject([{ confidence: 'sure', leg: { transaction_id: (await row(nb, 'out')).id, named_account_id: poupanca }, candidates: [{ transaction_id: arrived.id }] }]);
    expect(await match()).toBe(1);
    await expectOnePair();
    // Undo: a transfer without its other side again, not spending; and the app waits for the person.
    expect(await ok('budget_transfers_unlink', { budget_id: nb, transaction_ids: [arrived.id] })).toEqual({ unlinked: 1 });
    expect([await row(nb, 'out'), await row(nb, 'in')]).toMatchObject([waiting, { transfer_account_id: null, transfer_transaction_id: null }]);
    expect(await match()).toBe(0);
    expect(await suggestions()).toHaveLength(1);
    // Deleting the other side does the same.
    await ok('budget_transfers_link', { budget_id: nb, links: [{ transaction_id: arrived.id, account_id: (await row(nb, 'out')).account_id }] });
    await expectOnePair();
    await ok('budget_transactions_delete', { id: arrived.id, budget_id: nb });
    expect(await row(nb, 'out')).toMatchObject({ ...waiting, deleted: false });
  });

  test('every way a person makes the transfer uses the row that waits: no second row, no money counted twice', async () => {
    const ways: Record<string, (s: Awaited<ReturnType<typeof oneSided>>, id: string) => Promise<unknown>> = {
      'the other row': async (s, id) => ok('budget_transfers_link', { budget_id: s.nb, links: [{ transaction_id: id, counterpart_id: (await row(s.nb, 'out')).id }] }),
      'from the row that waits': async (s) => ok('budget_transfers_link', { budget_id: s.nb, links: [{ transaction_id: (await row(s.nb, 'out')).id, account_id: s.poupanca }] }),
      'the account': (s, id) => ok('budget_transfers_link', { budget_id: s.nb, links: [{ transaction_id: id, account_id: s.conta }] }),
      assign: (s, id) => ok('budget_transfers_assign', { budget_id: s.nb, account_id: s.conta, rows: [{ transaction_id: id }] }),
      'the payee': (s, id) => ok('budget_transactions_update', { id, budget_id: s.nb, patch: { payee: 'Transfer : Conta' } }),
    };
    for (const [name, way] of Object.entries(ways)) {
      const s = await oneSided(`hl7l-${name}`);
      await way(s, (await s.arrives()).id);
      await s.expectOnePair();
    }
    // Entered by hand in the account that was left out.
    const s = await oneSided('hl7l-by-hand');
    await ok('budget_transactions_create', { budget_id: s.nb, txn: { account_id: s.poupanca, date: iso(-1), payee: 'Transfer : Conta', category_id: null, memo: '', outflow: 0, inflow: 10_000, cleared: 'cleared', approved: true, flag: null, repeat: '' } });
    await expectComplete(await row(s.nb, 'out'), (await txns(s.nb, s.poupanca)).find((t) => !t.deleted)!);
    expect([await txns(s.nb, s.conta), await balances(s.conta), await balances(s.poupanca)]).toMatchObject([[{ import_id: 'out' }], [-10_000, 0], [10_000, 0]]);
  }, 60_000);

  test('a waiting row entered by hand outlives its other side, and one to an off-budget account keeps its category', async () => {
    const s = await oneSided('hl7l-hand');
    const id = (await row(s.nb, 'out')).id;
    await pool.query('UPDATE transactions SET import_id = NULL WHERE id = $1', [id]);
    const arrived = await s.arrives();
    await ok('budget_transfers_link', { budget_id: s.nb, links: [{ transaction_id: arrived.id, counterpart_id: id }] });
    await ok('budget_transactions_delete', { id: arrived.id, budget_id: s.nb });
    expect(await get(id)).toMatchObject({ ...s.waiting, deleted: false });
    expect(await balances(s.conta)).toEqual([-10_000, 0]);

    const { id: b, category } = await newBudget('hl7l-off');
    const [conta, invest] = [await account(b, 'Conta'), await account(b, 'Investimento', { on_budget: false })];
    const out = await imported(b, conta, 'out', -10_000, { payee_id: await payeeOf(invest), transfer_account_id: invest, category_id: category });
    await ok('budget_transactions_create', { budget_id: b, txn: { account_id: invest, date: iso(-1), payee: 'Transfer : Conta', category_id: null, memo: '', outflow: 0, inflow: 10_000, cleared: 'cleared', approved: true, flag: null, repeat: '' } });
    const [into] = await txns(b, invest);
    await expectComplete(await get(out), into!);
    expect((await get(out)).category_id).toBe(category);
    expect([await txns(b, conta), await balances(conta), await balances(invest)]).toMatchObject([[{ id: out }], [-10_000, 0], [10_000, 0]]);
  });

  test('one that waits for the person still does after its other side is deleted or becomes spending: the next row is offered, not linked', async () => {
    const ends: Record<string, (s: Awaited<ReturnType<typeof oneSided>>, id: string) => Promise<unknown>> = {
      deleted: (s, id) => ok('budget_transactions_delete', { id, budget_id: s.nb }),
      spending: (s, id) => ok('budget_transactions_update', { id, budget_id: s.nb, patch: { payee: 'Loja' } }),
      'spending, then deleted': async (s, id) => {
        await ok('budget_transactions_update', { id, budget_id: s.nb, patch: { payee: 'Loja' } });
        await ok('budget_transactions_delete', { id, budget_id: s.nb });
      },
    };
    for (const [name, end] of Object.entries(ends)) {
      const s = await oneSided(`hl7l-again-${name}`);
      const out = (await row(s.nb, 'out')).id;
      await pool.query(`INSERT INTO transfer_marks (transaction_id, budget_id, state) VALUES ($1, $2, 'manual')`, [out, s.nb]);
      const first = await s.arrives();
      await ok('budget_transfers_link', { budget_id: s.nb, links: [{ transaction_id: first.id, counterpart_id: out }] });
      await end(s, first.id);
      expect(await get(out), name).toMatchObject(s.waiting);
      const next = await s.arrives('in2');
      expect(await s.match(), name).toBe(0);
      expect(await get(out), name).toMatchObject(s.waiting);
      expect(JSON.stringify(await s.suggestions()), name).toContain(next.id);
    }
  }, 60_000);

  test('a transfer entered by hand for another day is another transfer: the row that waits stays, and both sides are written', async () => {
    const s = await oneSided('hl7l-another-day');
    const create = (date: string) =>
      ok('budget_transactions_create', { budget_id: s.nb, txn: { account_id: s.poupanca, date, payee: 'Transfer : Conta', category_id: null, memo: '', outflow: 0, inflow: 10_000, cleared: 'cleared', approved: true, flag: null, repeat: '' } });
    await create(iso(0));
    expect(await row(s.nb, 'out')).toMatchObject(s.waiting);
    const written = (await txns(s.nb, s.conta)).find((t) => t.import_id === null)!;
    await expectComplete((await txns(s.nb, s.poupanca)).find((t) => !t.deleted)!, written);
    expect([await balances(s.conta), await balances(s.poupanca)]).toEqual([[-20_000, 0], [10_000, 0]]);
    await expectLedgerConsistent(s.conta, s.poupanca);
  });

  test('one that existed before this version is offered and never linked by the app, also in a later copy', async () => {
    const s = await oneSided('hl7l-before');
    // As an earlier Fresh Start left it: no marks; one row waits, and two wait for each other.
    await pool.query('DELETE FROM transfer_marks WHERE budget_id = $1', [s.nb]);
    const b1 = await s.arrives('both-in', 20_000, { transfer_account_id: s.conta });
    const b2 = await s.arrives('both-out', -20_000, { transfer_account_id: s.poupanca }, s.conta);
    const dismissed = await s.arrives('no', -30_000, { transfer_account_id: s.poupanca }, s.conta);
    await pool.query(`INSERT INTO transfer_marks (transaction_id, budget_id, state) VALUES ($1, $2, 'dismissed')`, [dismissed.id, s.nb]);
    const arrived = await s.arrives();
    const sql = await Bun.file(new URL('../../../db/migrations/0034_one_sided_transfers.sql', import.meta.url)).text();
    await pool.query(sql.slice(sql.indexOf('INSERT INTO')));
    expect(await marks(s.nb)).toEqual(['both-in', 'both-out', 'no', 'out'].map((id) => ({ import_id: id, state: id === 'no' ? 'dismissed' : 'manual' })));

    const figures = await planFigures(s.nb, ['Conta', 'Poupança']);
    expect(await s.match()).toBe(0);
    expect(await planFigures(s.nb, ['Conta', 'Poupança'])).toEqual(figures);
    const offered = (await s.suggestions()).map((x: { id: string; confidence: string; candidates: { transaction_id: string }[] }) => [x.id, x.confidence, x.candidates.map((c) => c.transaction_id)]);
    expect(offered.sort()).toEqual([[b2.id, 'sure', [b1.id]], [(await row(s.nb, 'out')).id, 'sure', [arrived.id]]].sort());
    const copy = await (async () => {
      await pool.query('UPDATE accounts SET direct_import_linked = true WHERE budget_id = $1', [s.nb]);
      return freshStart(s.nb);
    })();
    expect(await withTransaction(pool, (client) => linkTransfers(client, copy))).toBe(0);
    // The person's own answer links it.
    await ok('budget_transfers_link', { budget_id: s.nb, links: [{ transaction_id: (await row(s.nb, 'out')).id, counterpart_id: arrived.id }] });
    await expectComplete(await row(s.nb, 'out'), await row(s.nb, 'in'));
  });

  test('it pairs only with a row of the account it names, and never gets a created side', async () => {
    const s = await oneSided('hl7l-only');
    const other = await account(s.nb, 'Outra', { linked: true });
    const elsewhere = await s.arrives('elsewhere', 10_000, {}, other);
    expect([await s.match(), await s.suggestions()]).toEqual([0, []]);
    const id = (await row(s.nb, 'out')).id;
    for (const link of [{ transaction_id: elsewhere.id, counterpart_id: id }, { transaction_id: id, counterpart_id: elsewhere.id }, { transaction_id: id, account_id: other }, { transaction_id: id, account_id: s.poupanca }])
      expect((await op('budget_transfers_link', { budget_id: s.nb, links: [link] })).json.code).toBe('transfer_already_linked');
    expect(await row(s.nb, 'out')).toMatchObject(s.waiting);
    expect(await txns(s.nb, s.poupanca)).toEqual([]);
  });

  test('several rows that could be it, or bank details against it, are left to the person', async () => {
    const several = await oneSided('hl7l-several');
    for (const id of ['in', 'in-2']) await several.arrives(id);
    expect(await several.match()).toBe(0);
    expect(await several.suggestions()).toMatchObject([{ confidence: 'choose', candidates: [{}, {}] }]);

    const against = await oneSided('hl7l-against');
    const arrived = await against.arrives();
    await pool.query(`INSERT INTO account_identities (account_id, budget_id, document, document_type, document_source) VALUES ($1, $2, '11144477735', 'cpf', 'user')`, [against.conta, against.nb]);
    // The bank says somebody else sent it.
    await pool.query(`INSERT INTO transaction_other_parties (transaction_id, budget_id, direction, document, document_type) VALUES ($1, $2, 'payer', '52998224725', 'cpf')`, [arrived.id, against.nb]);
    expect(await against.match()).toBe(0);
    expect(await against.suggestions()).toMatchObject([{ confidence: 'choose', candidates: [{ transaction_id: arrived.id, waits: { reason: 'contradicts' } }] }]);
  });

  test('a row that points at one that does not point back is not made a pair', async () => {
    const { id: b } = await newBudget('to4s-one-way');
    const [a, c] = [await account(b, 'Conta', { linked: true }), await account(b, 'Poupança', { linked: true })];
    const into = await imported(b, c, 'in', 70_000);
    await imported(b, a, 'out', -70_000, { transfer_account_id: c, transfer_transaction_id: into });
    const nb = await freshStart(b);
    for (const id of ['out', 'in']) expect((await row(nb, id)).transfer_transaction_id).toBeNull();
  });

  test('a pair the person undid stays undone in the copy, also for the matcher', async () => {
    const { id: b } = await newBudget('to4s-undone');
    const [a, c] = [await account(b, 'Conta', { linked: true }), await account(b, 'Poupança', { linked: true })];
    const out = await imported(b, a, 'out', -70_000);
    const into = await imported(b, c, 'in', 70_000);
    await ok('budget_transfers_link', { budget_id: b, links: [{ transaction_id: out, counterpart_id: into }] });
    await ok('budget_transfers_unlink', { budget_id: b, transaction_ids: [out] });
    const nb = await freshStart(b);
    await withTransaction(pool, (client) => linkTransfers(client, nb));
    for (const id of ['out', 'in']) expect(await row(nb, id)).toMatchObject({ transfer_account_id: null, transfer_transaction_id: null });
    expect(await marks(nb)).toEqual([{ import_id: 'in', state: 'manual' }, { import_id: 'out', state: 'manual' }]);
    expect(await linkRecords(nb)).toEqual([]);
  });

  test('a row released by its other side is taken back by it in the copy, and waits no longer when that side is deleted', async () => {
    const { id: b } = await newBudget('to4s-released');
    const [a, c] = [await account(b, 'Conta', { linked: true }), await account(b, 'Poupança', { linked: true })];
    for (const [id, amount] of [['x', -70_000], ['y', -90_000]] as const) {
      const out = await imported(b, a, `out-${id}`, amount);
      const into = await imported(b, c, `in-${id}`, -amount);
      await ok('budget_transfers_link', { budget_id: b, links: [{ transaction_id: out, counterpart_id: into }] });
      await ok('budget_transactions_update', { id: out, budget_id: b, patch: { payee: 'Loja' } });
    }
    expect(await marks(b)).toEqual([{ import_id: 'in-x', state: 'manual' }, { import_id: 'in-y', state: 'manual' }]);
    const nb = await freshStart(b);
    expect(await marks(nb)).toEqual(await marks(b));
    const nc = await accountIn(nb, 'Poupança');
    await ok('budget_transactions_update', { id: (await row(nb, 'out-x')).id, budget_id: nb, patch: { payee: 'Transfer : Poupança' } });
    await expectComplete(await row(nb, 'out-x'), await row(nb, 'in-x'));
    expect(await txns(nb, nc)).toHaveLength(2);
    await ok('budget_transactions_delete', { id: (await row(nb, 'out-y')).id, budget_id: nb });
    const again = await imported(nb, await accountIn(nb, 'Conta'), 'out-y2', -90_000);
    await withTransaction(pool, (client) => linkTransfers(client, nb));
    await expectComplete(await get(again), await row(nb, 'in-y'));
  });

  test('a step of the Assigned list is listed in the copy with the pairs carried, and can be taken back there', async () => {
    const { id: b } = await newBudget('to4s-step');
    const [a, c, d] = [await account(b, 'Conta', { linked: true }), await account(b, 'Poupança', { linked: true }), await account(b, 'Dinheiro')];
    const text = await payee(b, 'Aplicacao');
    const out = await imported(b, a, 'out', -70_000, { payee_id: text });
    await pool.query("UPDATE transactions SET import_payee_name = 'Aplicacao', import_payee_name_original = 'Aplicacao' WHERE id = $1", [out]);
    await imported(b, c, 'in', 70_000);
    const cash = await imported(b, a, 'out-cash', -10_000);
    await imported(b, d, 'in-cash', 10_000);
    await ok('budget_transfers_assign', { budget_id: b, account_id: c, rows: [{ transaction_id: out }], rule: { match_type: 'is', condition: 'Aplicacao' } });
    await ok('budget_transfers_assign', { budget_id: b, account_id: d, rows: [{ transaction_id: cash }] });
    const list = (budgetId: string) => ok('budget_transfers_assignments_list', { budget_id: budgetId });
    const old = await list(b);
    expect(old).toHaveLength(2);

    const nb = await freshStart(b);
    await expectNoDangling(nb);
    // The cash account is not carried, and its step with it.
    const steps = await list(nb);
    expect(steps).toHaveLength(1);
    const { id: _o, account_id: _oa, source_account_id: _os, ...was } = old.find((s: { account_id: string }) => s.account_id === c);
    expect(steps[0]).toMatchObject({ ...was, account_id: await accountIn(nb, 'Poupança'), source_account_id: await accountIn(nb, 'Conta') });
    expect(await ok('budget_transfers_assignment_undo', { budget_id: nb, assignment_id: steps[0].id })).toEqual({ unlinked: 1, skipped: 0, rule_removed: true, pairs_left_apart: 0 });
    const back = await row(nb, 'out');
    expect([await nameOf(back.payee_id), back.transfer_transaction_id]).toEqual(['Aplicacao', null]);
    expect(await list(b)).toEqual(old);
  });
});

describe.skipIf(!dbReady)('a budget copy writes nothing main does not', () => {
  test('an account whose pointer names another account\'s payee gets no new payee in the copy', async () => {
    const { id: b } = await newBudget('nq2f-copy-badptr');
    const x = await account(b, 'Bad X');
    const y = await account(b, 'Bad Y');
    const ownPayee = await payeeOf(x);
    await pool.query('UPDATE accounts SET transfer_payee_id = $1 WHERE id = $2', [await payeeOf(y), x]);
    await pool.query('DELETE FROM payees WHERE id = $1', [ownPayee]); // no payee points at X any more
    const oldCount = (await pool.query('SELECT count(*)::int AS n FROM payees WHERE budget_id = $1', [b])).rows[0].n;
    const res = await op('budget_fresh_start', { budget_id: b });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    const nb = res.json.created.id as string;
    budgets.push(nb);
    expect((await pool.query('SELECT count(*)::int AS n FROM payees WHERE budget_id = $1', [nb])).rows[0].n).toBe(oldCount);
    const ptr = (await pool.query('SELECT a.name, p.name AS payee FROM accounts a JOIN payees p ON p.id = a.transfer_payee_id WHERE a.budget_id = $1 ORDER BY a.name', [nb])).rows;
    expect(ptr).toEqual([{ name: 'Bad X', payee: 'Transfer : Bad Y' }, { name: 'Bad Y', payee: 'Transfer : Bad Y' }]);
    expect((await pool.query("SELECT count(*)::int AS n FROM payees WHERE budget_id = $1 AND name = 'Transfer : Bad X'", [nb])).rows[0].n).toBe(0);
  });
});
