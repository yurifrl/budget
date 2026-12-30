/**
 * Fresh Start of a budget whose account is linked to a bank (budget-pcva): the link moves to the replacement with the
 * history, what the bank said about each row and who holds the account, and the next sync goes on from there: nothing
 * imported twice, nothing deleted coming back, the archive left alone. DB-gated.
 */
import { afterAll, beforeAll, expect, describe, test } from 'bun:test';
import { Hono } from 'hono';

import { newId } from '@shared/id';
import budget, { ledger } from './budget';
import { contracts } from './catalog';
import * as connectionStore from './connections/store';
import { syncConnectionTransactions } from './connections/sync';
import type { AggregatedTransaction, BankAggregator } from './connections/types';
import { pool, withTransaction } from './core/db';
import { dbReady } from './core/test-gate';
import { makeOpCaller } from './core/test-op';
import { httpOnError } from './core/validate';
import type { IdentityUser } from './user';

const user: IdentityUser = { id: newId(), email: 'fresh-linked@freshlinked.test', googleSub: null, role: 'user', status: 'active' };
const app = new Hono();
app.onError(httpOnError);
app.use('*', (c, next) => {
  c.set('user', user);
  return next();
});
app.route('/', budget);
const op = makeOpCaller(app, contracts);

const EXTERNAL = `ext-${newId()}`;
const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
const party = (name: string, document: string, account: string) => ({
  name, documentNumber: { type: 'CPF', value: document }, branchNumber: '0001', accountNumber: account, routingNumber: '260',
});
const up = (id: string, amount: number, over: { date?: string; cleared?: boolean; card?: boolean } = {}): AggregatedTransaction => {
  const date = over.date ?? day(-2);
  return {
    externalId: id, externalAccountId: EXTERNAL, description: `Loja ${id}`, amount, date, currencyCode: null, cleared: over.cleared ?? true,
    raw: {
      id, accountId: EXTERNAL, date: `${date}T12:00:00.000Z`, description: `Loja ${id}`, status: over.cleared === false ? 'PENDING' : 'POSTED', category: 'Shopping',
      paymentData: { paymentMethod: 'PIX', payer: party('ANA SOUZA', '***.456.789-**', '10946-6'), receiver: party(`Loja ${id}`, '987.***.***-00', '55555-5') },
      ...(over.card ? { creditCardMetadata: { installmentNumber: 1, totalInstallments: 3, purchaseDate: date } } : {}),
    },
  };
};
let upstream: AggregatedTransaction[] = [];
const aggregator = {
  environment: 'production',
  listExternalAccounts: async () => [{ externalId: EXTERNAL, name: 'Conta', type: 'BANK', currencyCode: 'BRL', balance: null, institution: null }],
  listTransactions: async () => ({ transactions: upstream.map((t) => ({ ...t })), hasMore: false }),
  fetchInstitution: async () => null,
} as unknown as BankAggregator;
let connectionId = '';
const sync = () => syncConnectionTransactions({ userId: user.id, connectionId, aggregator });

const BANK_TABLES = ['connection_transactions', 'pluggy_transactions', 'pluggy_card_transactions', 'pluggy_transaction_parties', 'transaction_other_parties', 'statement_rows'];
/** Everything the bank tables hold for a budget, by import id instead of by this app's ids. */
async function bankRows(budgetId: string): Promise<Record<string, unknown[]>> {
  const out: Record<string, unknown[]> = {};
  for (const table of BANK_TABLES) {
    const { rows } = await pool.query(
      `SELECT to_jsonb(s) - 'transaction_id' - 'budget_id' || jsonb_build_object('import_id', t.import_id) AS row
         FROM ${table} s JOIN transactions t ON t.id = s.transaction_id WHERE s.budget_id = $1 AND t.budget_id = $1
        ORDER BY t.import_id, to_jsonb(s)->>'role'`,
      [budgetId],
    );
    out[table] = rows.map((r) => r.row);
  }
  return out;
}
const ledgerRows = async (budgetId: string) =>
  (
    await pool.query(
      `SELECT t.import_id, t.amount::int AS amount, t.deleted, t.cleared::text AS cleared, c.name AS category
         FROM transactions t LEFT JOIN categories c ON c.id = t.category_id WHERE t.budget_id = $1 ORDER BY t.import_id NULLS LAST`,
      [budgetId],
    )
  ).rows;
const accountOf = async (budgetId: string) =>
  (
    await pool.query(
      `SELECT id, connection_id, external_account_id, institution, cleared_balance::int AS cleared, uncleared_balance::int AS uncleared
         FROM accounts WHERE budget_id = $1 AND name = 'Conta'`,
      [budgetId],
    )
  ).rows[0];
const identityOf = async (accountId: string) => {
  const { account_id: _a, budget_id: _b, created_at: _c, updated_at: _u, ...identity } = (await pool.query('SELECT * FROM account_identities WHERE account_id = $1', [accountId])).rows[0];
  return identity;
};
async function expectBalanced(budgetId: string) {
  const { rows } = await pool.query(
    `SELECT COALESCE(sum(amount) FILTER (WHERE cleared <> 'uncleared'), 0)::int AS cleared, COALESCE(sum(amount) FILTER (WHERE cleared = 'uncleared'), 0)::int AS uncleared
       FROM transactions WHERE account_id = $1 AND NOT deleted AND NOT upcoming`,
    [(await accountOf(budgetId)).id],
  );
  expect(await accountOf(budgetId)).toMatchObject(rows[0]);
}

async function cleanup() {
  await pool.query('DELETE FROM budgets WHERE owner_user_id = $1', [user.id]);
  await pool.query('DELETE FROM connections WHERE user_id = $1', [user.id]);
  await pool.query('DELETE FROM users WHERE id = $1', [user.id]);
}
beforeAll(async () => {
  if (dbReady) await pool.query(`INSERT INTO users (id, email, role) VALUES ($1, $2, 'user')`, [user.id, user.email]);
});
afterAll(async () => {
  if (dbReady) await cleanup();
});

describe.skipIf(!dbReady)('fresh start of a budget linked to a bank', () => {
  let old = '';
  let fresh = '';

  test('the link moves with the history, the bank data and the identity; the archive keeps its rows', async () => {
    old = (await op('budget_create', { name: 'Casa' })).json.id;
    const accountId = (await op('budget_accounts_create', { budget_id: old, name: 'Conta', type: 'checking' })).json.id as string;
    connectionId = (
      await connectionStore.upsertConnection({ userId: user.id, provider: 'pluggy', externalId: `item-${newId()}`, clientUserId: user.id, status: 'connected', environment: 'production' })
    ).id;
    expect((await op('budget_accounts_update', { id: accountId, budget_id: old, link: { connectionId, externalAccountId: EXTERNAL, institution: 'Nubank' } })).status).toBe(200);
    await ledger.saveBankAccountIdentity(pool, old, accountId, {
      document: '***456789**', documentType: 'cpf', bankCode: '260', ispb: '18236120', branch: '0001', accountNumber: '10946-6', holderName: 'ANA SOUZA',
    });
    await op('budget_account_identity_set', { id: accountId, budget_id: old, holder_name: 'Ana' });

    // Posted, deleted by the person, pending, and an instalment the bank dates in the future.
    upstream = [up('a', -10_000), up('b', -20_000), up('c', -30_000, { cleared: false }), up('d', -40_000, { date: day(5), cleared: false, card: true })];
    expect((await sync()).added).toBe(4);
    const idOf = async (id: string) => (await pool.query('SELECT id FROM transactions WHERE budget_id = $1 AND import_id = $2', [old, `pluggy:${id}`])).rows[0].id as string;
    const group = (await op('budget_groups_list', { budget_id: old })).json[0].id;
    const category = (await op('budget_categories_create', { budget_id: old, group_id: group, name: 'Mercado', sort_order: 0 })).json.id;
    await pool.query('UPDATE transactions SET category_id = $2 WHERE id = $1', [await idOf('a'), category]);
    expect((await op('budget_transactions_delete', { id: await idOf('b'), budget_id: old })).status).toBeLessThan(300);
    // Entered by hand for a later day: counts in the old balance, is not carried.
    await op('budget_transactions_create', { budget_id: old, txn: { account_id: accountId, date: day(20), payee: 'Depois', category_id: null, memo: '', outflow: 7_000, inflow: 0, cleared: 'uncleared', approved: true, flag: null, repeat: '' } });
    await pool.query(`INSERT INTO transfer_marks (transaction_id, budget_id, state, previous) VALUES ($1, $2, 'dismissed', '{"state":"manual","released":null}')`, [await idOf('a'), old]);
    await pool.query(`INSERT INTO connection_account_backfill (account_id, cursor, before_date, rows_pulled) VALUES ($1, 'next', '2020-01-01', 4)`, [accountId]);
    await expectBalanced(old);

    const before = { bank: await bankRows(old), rows: await ledgerRows(old), identity: await identityOf(accountId) };
    for (const table of BANK_TABLES.filter((t) => t !== 'statement_rows')) expect(before.bank[table]!.length, table).toBeGreaterThan(0);

    const res = await op('budget_fresh_start', { budget_id: old });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    fresh = res.json.created.id;

    expect(await accountOf(old)).toMatchObject({ connection_id: null, external_account_id: null, institution: null });
    const moved = await accountOf(fresh);
    expect(moved).toMatchObject({ connection_id: connectionId, external_account_id: EXTERNAL, institution: 'Nubank', cleared: -10_000, uncleared: -70_000 });
    await expectBalanced(fresh);
    await expectBalanced(old);

    expect(await bankRows(old)).toEqual(before.bank);
    expect(await ledgerRows(old)).toEqual(before.rows);
    expect(await bankRows(fresh)).toEqual(before.bank);
    expect(await ledgerRows(fresh)).toEqual(before.rows.filter((r) => r.import_id !== null));
    expect(before.identity).toMatchObject({ document: '***456789**', bank_source: 'bank', holder_name: 'Ana', holder_name_source: 'user' });
    expect(await identityOf(moved.id)).toEqual(before.identity);
    expect(await identityOf(accountId)).toEqual(before.identity);
    expect((await pool.query('SELECT state, previous FROM transfer_marks WHERE budget_id = $1', [fresh])).rows).toEqual([{ state: 'dismissed', previous: { state: 'manual', released: null } }]);
    expect((await pool.query('SELECT account_id FROM connection_account_backfill WHERE account_id = ANY($1)', [[accountId, moved.id]])).rows).toEqual([{ account_id: moved.id }]);
  });

  test('the next sync goes on in the replacement: changes land, nothing twice, the deleted row stays deleted, the archive is untouched', async () => {
    const archived = { rows: await ledgerRows(old), bank: await bankRows(old) };
    upstream = [up('a', -10_000), up('b', -20_000), up('c', -33_000), up('d', -40_000, { date: day(5), cleared: false, card: true }), up('e', -5_000)];
    const result = await sync();
    expect(result).toMatchObject({ added: 1, updated: 1, duplicates: 2, skipped_deleted: 1, blocked: 0, deleted: 0, failed: 0 });
    const rows = await ledgerRows(fresh);
    expect(rows.map((r) => [r.import_id, r.amount, r.deleted])).toEqual([
      ['pluggy:a', -10_000, false], ['pluggy:b', -20_000, true], ['pluggy:c', -33_000, false], ['pluggy:d', -40_000, false], ['pluggy:e', -5_000, false],
    ]);
    expect(rows[0].category).toBe('Mercado');
    await expectBalanced(fresh);
    expect({ rows: await ledgerRows(old), bank: await bankRows(old) }).toEqual(archived);
  });

  test('waits for a running sync, then answers 409 and changes nothing', async () => {
    await withTransaction(pool, async (client) => {
      await ledger.lockBudgetImportWrites(client, [fresh], 'exclusive');
      const res = await op('budget_fresh_start', { budget_id: fresh });
      expect(res.status).toBe(409);
      expect(res.json.code).toBe('bank_sync_running');
    });
    expect((await accountOf(fresh)).connection_id).toBe(connectionId);
  }, 20_000);
});
