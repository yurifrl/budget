/**
 * Transfer assignments through the operations (budget-dldp): assigning a source (rows of one account, direction and bank
 * text) to an account in one step (matched rows, mirrors, the rule on the account's transfer payee), the rule check, the
 * one-step undo and the list; then what the saved rule does to the next imports (a mirror at once in an account without a
 * bank connection; in one with a connection, the bank's own row is linked, or takes the place of a mirror). DB-gated.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { Hono } from 'hono';

import { contracts } from '../../catalog';
import { pool, withTransaction } from '../../core/db';
import { dbReady } from '../../core/test-gate';
import { makeOpCaller } from '../../core/test-op';
import { httpOnError } from '../../core/validate';
import type { IdentityUser } from '../../user';
import budget from '..';
import { linkTransfers } from '../domain/transfer-links';

const user: IdentityUser = { id: crypto.randomUUID(), email: 'dldp-assign@syscd.local', googleSub: null, role: 'user', status: 'active' };
const app = new Hono();
app.onError(httpOnError);
app.use('*', (c, next) => {
  c.set('user', user);
  return next();
});
app.route('/', budget);
const op = makeOpCaller(app, contracts);

const B = crypto.randomUUID();
const nubank = crypto.randomUUID();
const empresa = crypto.randomUUID();
const itau = crypto.randomUUID();
const conn = crypto.randomUUID();
const conn2 = crypto.randomUUID();
let seq = 0;
const TEXT = 'Transferência Recebida|YURI FREIRE LIMA';
const SAME_PERSON = { category: 'Same person transfer', operationType: 'PIX' };

/** A synced bank row with the bank's text in its stored provider object (what renaming rules and sources read). */
async function synced(account: string, amount: number, date: string, text: string): Promise<string> {
  const p = await pool.query<{ id: string }>(
    `INSERT INTO payees (budget_id, name) VALUES ($1, $2) ON CONFLICT (budget_id, name) DO UPDATE SET name = EXCLUDED.name RETURNING id`,
    [B, text],
  );
  const t = await pool.query<{ id: string }>(
    `INSERT INTO transactions (budget_id, account_id, date, amount, payee_id, cleared, approved, repeat, deleted,
       import_id, import_payee_name, import_payee_name_original)
     VALUES ($1,$2,$3,$4,$5,'cleared',false,'never',false,$6,$7,$7) RETURNING id`,
    [B, account, date, amount, p.rows[0].id, `dldp:${++seq}`, text],
  );
  const id = t.rows[0].id;
  await pool.query(
    `INSERT INTO connection_transactions (transaction_id, budget_id, provider, external_transaction_id, last_synced_payload, blocked, raw_payload, bank_text)
     VALUES ($1,$2,'dldp',$3,$4,false,$5,$6)`,
    [id, B, `x-${seq}`, JSON.stringify({ date, amount, memo: '', payee: text }), JSON.stringify({ description: text, ...SAME_PERSON }), text],
  );
  return id;
}

const get = async (id: string) =>
  (
    await pool.query<{ transfer_account_id: string | null; transfer_transaction_id: string | null; deleted: boolean; payee: string | null; account_id: string }>(
      `SELECT t.transfer_account_id, t.transfer_transaction_id, t.deleted, t.account_id, p.name AS payee
         FROM transactions t LEFT JOIN payees p ON p.id = t.payee_id WHERE t.id = $1`,
      [id],
    )
  ).rows[0];
const transferPayee = async (account: string) =>
  (await pool.query<{ id: string }>('SELECT id FROM payees WHERE budget_id = $1 AND transfer_account_id = $2 AND NOT deleted', [B, account])).rows[0]?.id;
const rulesOf = async (account: string) =>
  (
    await pool.query<{ match_type: string; condition: string }>(
      `SELECT r.match_type, r.condition FROM payee_renaming_rules r JOIN payees p ON p.id = r.payee_id
        WHERE r.budget_id = $1 AND p.transfer_account_id = $2`,
      [B, account],
    )
  ).rows;
const balance = async (account: string) =>
  Number((await pool.query<{ b: string }>('SELECT (cleared_balance + uncleared_balance)::text AS b FROM accounts WHERE id = $1', [account])).rows[0].b);
const suggestions = async () => {
  const res = await op('budget_transfer_suggestions_list', { budget_id: B });
  expect(res.status).toBe(200);
  return res.json as { id: string; confidence: string; leg: { transaction_id: string; bank_text: string | null; named_account_id: string | null } }[];
};
const runLinker = () => withTransaction(pool, (c) => linkTransfers(c, B));
const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);

describe.skipIf(!dbReady)('transfer assignments (operations)', () => {
  beforeAll(async () => {
    await pool.query(`INSERT INTO users (id, google_sub, email, role, status) VALUES ($1,$2,$3,'user','active')`, [user.id, user.id, user.email]);
    await pool.query('INSERT INTO budgets (id, name, owner_user_id) VALUES ($1,$2,$3)', [B, 'dldp', user.id]);
    // Two banks (two connections): checking to checking within one bank is never a transfer the matcher links.
    await pool.query(
      `INSERT INTO connections (id, user_id, provider, external_id, status) VALUES ($1, $3, 'dldp', $4, 'connected'), ($2, $3, 'dldp', $5, 'connected')`,
      [conn, conn2, user.id, `ext-${conn}`, `ext-${conn2}`],
    );
    await pool.query(
      `INSERT INTO accounts (id, budget_id, name, type, account_group, connection_id) VALUES
       ($1,$4,'Nubank Conta','checking','CASH',$5),($2,$4,'Empresa','checking','CASH',NULL),($3,$4,'Itau Conta','checking','CASH',$6)`,
      [nubank, empresa, itau, B, conn, conn2],
    );
  });
  beforeEach(async () => {
    await pool.query('DELETE FROM transfer_assignments WHERE budget_id = $1', [B]);
    await pool.query('DELETE FROM transactions WHERE budget_id = $1', [B]);
    await pool.query('DELETE FROM payee_renaming_rules WHERE budget_id = $1', [B]);
    // The old one-rule columns mirror a payee's first rule: clear them too, or they read as a rule.
    await pool.query('UPDATE payees SET rename_match_type = NULL, rename_condition = NULL WHERE budget_id = $1', [B]);
    await pool.query('UPDATE accounts SET cleared_balance = 0, uncleared_balance = 0 WHERE budget_id = $1', [B]);
  });
  afterAll(async () => {
    await pool.query('DELETE FROM budgets WHERE id = $1', [B]);
    await pool.query('DELETE FROM connections WHERE id = ANY($1)', [[conn, conn2]]);
    await pool.query('DELETE FROM users WHERE id = $1', [user.id]);
  });

  test('the suggestions carry each row\'s bank text and the account a transfer payee rule names', async () => {
    const a = await synced(nubank, 200_000, '2026-11-01', TEXT);
    let [s] = await suggestions();
    expect(s.leg).toMatchObject({ transaction_id: a, bank_text: TEXT, named_account_id: null });
    await op('budget_payees_rename_rules_add', { id: await ensureTransferPayeeId(empresa), budget_id: B, match_type: 'is', condition: TEXT.toLowerCase() });
    [s] = await suggestions();
    expect(s.leg.named_account_id).toBe(empresa);
  });

  test('assign: every row linked in one step (a mirror where nothing is there), the rule saved; undo puts it all back', async () => {
    const rows = [await synced(nubank, 200_000, '2026-11-01', TEXT), await synced(nubank, 500_000, '2026-11-05', ` ${TEXT.toLowerCase()} `)];
    expect((await suggestions()).length).toBe(2);
    const res = await op('budget_transfers_assign', {
      budget_id: B,
      account_id: empresa,
      rows: rows.map((id) => ({ transaction_id: id })),
      rule: { match_type: 'is', condition: TEXT },
    });
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ linked: 2, matched: 0, mirrors: 2, rule_created: true });
    for (const id of rows) {
      const row = await get(id);
      expect(row.transfer_account_id).toBe(empresa);
      expect((await get(row.transfer_transaction_id!)).account_id).toBe(empresa);
    }
    expect(await balance(empresa)).toBe(-700_000);
    expect(await rulesOf(empresa)).toEqual([{ match_type: 'is', condition: TEXT }]);
    expect(await suggestions()).toEqual([]);

    const listed = await op('budget_transfers_assignments_list', { budget_id: B, account_id: nubank });
    expect(listed.json).toEqual([
      expect.objectContaining({ id: res.json.assignment_id, account_id: empresa, source_account_id: nubank, text: TEXT, rows: 2, still_linked: 2, amount: 700_000, rule_kept: true }),
    ]);

    const undo = await op('budget_transfers_assignment_undo', { budget_id: B, assignment_id: res.json.assignment_id });
    expect(undo.json).toEqual({ unlinked: 2, skipped: 0, rule_removed: true });
    for (const id of rows) expect((await get(id)).transfer_account_id).toBeNull();
    expect(await balance(empresa)).toBe(0);
    expect(await rulesOf(empresa)).toEqual([]);
    // The rows are back where they were: suggestions, no mark left behind.
    expect((await suggestions()).map((s) => s.id).sort()).toEqual([...rows].sort());
    expect((await pool.query('SELECT 1 FROM transfer_marks WHERE transaction_id = ANY($1)', [rows])).rowCount).toBe(0);
    expect((await op('budget_transfers_assignments_list', { budget_id: B })).json).toEqual([]);
    // Once only.
    expect((await op('budget_transfers_assignment_undo', { budget_id: B, assignment_id: res.json.assignment_id })).json).toEqual({ unlinked: 0, skipped: 2, rule_removed: false });
  });

  test('a matching row in the account is linked instead of a mirror; an existing rule is kept by the undo', async () => {
    const out = await synced(itau, -300_000, '2026-11-02', 'Pix enviado Yuri');
    const back = await synced(nubank, 300_000, '2026-11-02', 'Pix recebido Yuri');
    await op('budget_payees_rename_rules_add', { id: await ensureTransferPayeeId(nubank), budget_id: B, match_type: 'is', condition: 'Pix enviado Yuri' });
    const res = await op('budget_transfers_assign', {
      budget_id: B,
      account_id: nubank,
      rows: [{ transaction_id: out }],
      rule: { match_type: 'is', condition: 'PIX ENVIADO YURI' },
    });
    expect(res.json).toMatchObject({ linked: 1, matched: 1, mirrors: 0, rule_created: false });
    expect((await get(out)).transfer_transaction_id).toBe(back);
    const undo = await op('budget_transfers_assignment_undo', { budget_id: B, assignment_id: res.json.assignment_id });
    expect(undo.json).toMatchObject({ unlinked: 1, rule_removed: false });
    expect(await get(back)).toMatchObject({ transfer_account_id: null, deleted: false });
    expect(await rulesOf(nubank)).toHaveLength(1);
  });

  test('a rule that misses a row, or that another payee holds, writes nothing', async () => {
    const a = await synced(nubank, 200_000, '2026-11-01', TEXT);
    const b = await synced(nubank, 100_000, '2026-11-01', 'Outra coisa');
    const miss = await op('budget_transfers_assign', {
      budget_id: B,
      account_id: empresa,
      rows: [{ transaction_id: a }, { transaction_id: b }],
      rule: { match_type: 'is', condition: TEXT },
    });
    expect(miss.status).toBe(400);
    expect(miss.json.code).toBe('transfer_rule_mismatch');
    await op('budget_payees_rename_rules_add', { id: await ensureTransferPayeeId(itau), budget_id: B, match_type: 'is', condition: TEXT });
    const held = await op('budget_transfers_assign', { budget_id: B, account_id: empresa, rows: [{ transaction_id: a }], rule: { match_type: 'is', condition: TEXT } });
    expect(held.status).toBe(409);
    expect(held.json.code).toBe('rename_rule_exists');
    expect((await get(a)).transfer_account_id).toBeNull();
    expect(await balance(empresa)).toBe(0);
    expect((await pool.query('SELECT 1 FROM transfer_assignments WHERE budget_id = $1', [B])).rowCount).toBe(0);
  });

  test('assign refuses the rows\' own account and rows already linked', async () => {
    const a = await synced(nubank, 200_000, '2026-11-01', TEXT);
    expect((await op('budget_transfers_assign', { budget_id: B, account_id: nubank, rows: [{ transaction_id: a }] })).status).toBe(400);
    expect((await op('budget_transfers_assign', { budget_id: B, account_id: empresa, rows: [{ transaction_id: a }] })).status).toBe(200);
    const again = await op('budget_transfers_assign', { budget_id: B, account_id: itau, rows: [{ transaction_id: a }] });
    expect(again.status).toBe(409);
    expect(again.json.code).toBe('transfer_already_linked');
  });

  test('future rows: an import the saved rule names gets its mirror at once when the account has no bank connection', async () => {
    await op('budget_payees_rename_rules_add', { id: await ensureTransferPayeeId(empresa), budget_id: B, match_type: 'is', condition: TEXT });
    const bulk = (date: string) => ({ date, payee: TEXT, memo: '', outflow: 0, inflow: 200_000, category_id: null });
    const res = await op('budget_transactions_bulk_import', { budget_id: B, account_id: nubank, txns: [bulk(daysAgo(1))] });
    expect(res.json).toMatchObject({ imported: 1 });
    const [row] = (await pool.query<{ id: string }>('SELECT id FROM transactions WHERE budget_id = $1 AND account_id = $2 AND NOT deleted', [B, nubank])).rows;
    expect((await get(row.id)).transfer_account_id).toBe(empresa);
    expect(await balance(empresa)).toBe(-200_000);
    expect(await suggestions()).toEqual([]);
  });

  test('future rows: a row already stored never moves by itself, and a hint to a connected account waits for its own row', async () => {
    // Stored with a hint before (an apply of the rule, an earlier import): the link run leaves it a suggestion.
    const old = await synced(nubank, 200_000, daysAgo(1), TEXT);
    await pool.query('INSERT INTO transfer_hints (transaction_id, budget_id, account_id) VALUES ($1,$2,$3)', [old, B, empresa]);
    await runLinker();
    expect((await get(old)).transfer_account_id).toBeNull();
    expect((await suggestions()).map((s) => s.id)).toEqual([old]);
    // A fresh hinted row to a connected account: no mirror (its row may still come), linked when it does.
    const fresh = await synced(itau, -300_000, daysAgo(1), 'Pix enviado Yuri');
    await pool.query('INSERT INTO transfer_hints (transaction_id, budget_id, account_id) VALUES ($1,$2,$3)', [fresh, B, nubank]);
    await withTransaction(pool, (c) => linkTransfers(c, B, undefined, new Set([fresh])));
    expect((await get(fresh)).transfer_account_id).toBeNull();
    const back = await synced(nubank, 300_000, daysAgo(1), 'Pix recebido');
    await runLinker();
    expect((await get(fresh)).transfer_transaction_id).toBe(back);
  });

  test('a mirror in a connected account is replaced by the bank\'s own row when it arrives (no duplicate), and undo still works', async () => {
    const a = await synced(itau, -300_000, daysAgo(2), 'Pix enviado Yuri');
    const res = await op('budget_transfers_assign', { budget_id: B, account_id: nubank, rows: [{ transaction_id: a }] });
    expect(res.json).toMatchObject({ mirrors: 1 });
    const mirror = (await get(a)).transfer_transaction_id!;
    expect(await balance(nubank)).toBe(300_000);
    const bank = await synced(nubank, 300_000, daysAgo(1), 'Pix recebido');
    await pool.query("UPDATE accounts SET cleared_balance = cleared_balance + 300000 WHERE id = $1", [nubank]); // the sync counts it
    await runLinker();
    expect((await get(mirror)).deleted).toBe(true);
    expect((await get(a)).transfer_transaction_id).toBe(bank);
    expect((await get(bank)).transfer_transaction_id).toBe(a);
    expect(await balance(nubank)).toBe(300_000);
    const undo = await op('budget_transfers_assignment_undo', { budget_id: B, assignment_id: res.json.assignment_id });
    expect(undo.json).toMatchObject({ unlinked: 1 });
    expect(await get(bank)).toMatchObject({ transfer_account_id: null, deleted: false, payee: 'Pix recebido' });
    expect((await get(a)).transfer_account_id).toBeNull();
  });
});

async function ensureTransferPayeeId(account: string): Promise<string> {
  const found = await transferPayee(account);
  if (found) return found;
  const { ensureTransferPayee } = await import('../domain/transfer-payees');
  return ensureTransferPayee(pool, B, account);
}

describe('mirror adoption pairs (pure)', () => {
  test('only one-to-one: a mirror with two possible bank rows, or a bank row two mirrors could be, is left alone', async () => {
    const { oneToOne } = await import('../domain/transfer-links');
    const pairs = [
      { mirror_id: 'm1', bank_row_id: 'b1' },
      { mirror_id: 'm2', bank_row_id: 'b2' },
      { mirror_id: 'm2', bank_row_id: 'b3' },
      { mirror_id: 'm3', bank_row_id: 'b4' },
      { mirror_id: 'm4', bank_row_id: 'b4' },
    ];
    expect(oneToOne(pairs)).toEqual([{ mirror_id: 'm1', bank_row_id: 'b1' }]);
  });
});
