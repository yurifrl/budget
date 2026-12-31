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
import { analyzeCopiedTables } from './budget/store/budgets';
import categorize from './categorize/router';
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
app.route('/categorize', categorize);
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
    upstream = [up('a', -10_000), up('b', -20_000), up('c', -30_000, { cleared: false }), up('d', -40_000, { date: day(0), cleared: false, card: true })];
    expect((await sync()).added).toBe(4);
    // A sync takes no row of a later day; one stored before is such a row.
    await pool.query("UPDATE transactions SET date = $2 WHERE budget_id = $1 AND import_id = 'pluggy:d'", [old, day(5)]);
    await pool.query("UPDATE connection_transactions SET synced_date = $2 WHERE budget_id = $1 AND external_transaction_id = 'd'", [old, day(5)]);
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

  test('refreshes the statistics once the copy is committed, and a failure of that fails nothing', async () => {
    const id = (await op('budget_create', { name: 'Estatística' })).json.id as string;
    const query = pool.query;
    let committed: unknown;
    pool.query = (async (...args: Parameters<typeof query>) => {
      if (!String(args[0]).startsWith('ANALYZE')) return Reflect.apply(query, pool, args);
      committed = (await Reflect.apply(query, pool, ['SELECT archived_at IS NOT NULL AS archived FROM budgets WHERE id = $1', [id]])).rows[0].archived;
      throw new Error('no statistics today');
    }) as typeof query;
    try {
      const res = await op('budget_fresh_start', { budget_id: id });
      expect(res.status).toBe(200);
      expect(committed).toBe(true);
      expect((await op('budget_accounts_list', { budget_id: res.json.created.id })).status).toBe(200);
    } finally {
      pool.query = query;
    }
  });

  test('a slow refresh does not hold the answer: it goes on by itself, gives its connection back and a late failure is only logged', async () => {
    const [query, warn] = [pool.query, console.warn];
    const busy = () => pool.totalCount - pool.idleCount;
    const unhandled: unknown[] = [];
    const onUnhandled = (err: unknown) => unhandled.push(err);
    process.on('unhandledRejection', onUnhandled);
    try {
      for (const [slow, message] of [['SELECT pg_sleep(2)', null], ['SELECT 1 / (length(pg_sleep(2)::text))', 'division by zero']] as const) {
        const logged: string[] = [];
        console.warn = (line: string) => void logged.push(line);
        let refresh: Promise<unknown> | undefined;
        const db = { query: () => (refresh = (Reflect.apply(query, pool, [slow]) as Promise<unknown>).finally(() => { ended = true; })) } as unknown as Pick<typeof pool, 'query'>;
        const before = busy();
        let ended = false;
        await analyzeCopiedTables(db, 100);
        expect([ended, busy(), logged]).toEqual([false, before + 1, []]);
        await refresh!.catch(() => undefined);
        await Bun.sleep(20);
        expect(busy()).toBe(before);
        expect(logged).toEqual(message ? [`fresh start: statistics not refreshed: ${message}`] : []);
      }
      expect(unhandled).toEqual([]);
    } finally {
      console.warn = warn;
      process.off('unhandledRejection', onUnhandled);
    }
  }, 20_000);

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

/**
 * Bank rows in accounts without a link: the person moved them there, or the account was unlinked and its bank account feeds
 * another one now. The account starts at zero, and the bank ids stay known: neither a sync nor a re-import brings them back.
 */
describe.skipIf(!dbReady)('fresh start with bank rows in accounts that have no link', () => {
  const [MAIN, SECOND, THIRD] = [`main-${newId()}`, `second-${newId()}`, `third-${newId()}`];
  let bank: Record<string, AggregatedTransaction[]> = {};
  const banks = {
    ...aggregator,
    listTransactions: async (externalId: string, window?: { from?: string }) => ({
      transactions: (bank[externalId] ?? []).filter((t) => !window?.from || t.date >= window.from).map((t) => ({ ...t })), hasMore: false,
    }),
  } as unknown as BankAggregator;
  const row = (externalAccountId: string, id: string, amount: number, over = {}): AggregatedTransaction => {
    const txn = up(id, amount, over);
    return { ...txn, externalAccountId, raw: { ...(txn.raw as object), accountId: externalAccountId } };
  };
  const rowId = async (budgetId: string, id: string) =>
    (await pool.query('SELECT id FROM transactions WHERE budget_id = $1 AND import_id = $2', [budgetId, `pluggy:${id}`])).rows[0].id as string;
  const link = (budgetId: string, accountId: string, externalAccountId: string | null) =>
    ok('budget_accounts_update', { id: accountId, budget_id: budgetId, link: { connectionId: externalAccountId && connection, externalAccountId, institution: null } });
  let connection = '';
  const pull = (ignoreWatermark: boolean) => syncConnectionTransactions({ userId: user.id, connectionId: connection, aggregator: banks, ignoreWatermark });
  const ok = async (name: string, input: Record<string, unknown>) => {
    const res = await op(name, input);
    expect(res.status, `${name} ${JSON.stringify(res.json)}`).toBeLessThan(300);
    return res.json;
  };
  /** Each account's live import ids and balance. */
  const accounts = async (budgetId: string) =>
    Object.fromEntries(
      (
        await pool.query(
          `SELECT a.name, (a.cleared_balance + a.uncleared_balance)::int AS balance, COALESCE(sum(t.amount), 0)::int AS total,
                  COALESCE(array_agg(t.import_id ORDER BY t.import_id) FILTER (WHERE t.id IS NOT NULL), '{}') AS ids
             FROM accounts a LEFT JOIN transactions t ON t.account_id = a.id AND NOT t.deleted WHERE a.budget_id = $1 GROUP BY a.id`,
          [budgetId],
        )
      ).rows.map(({ name, ...rest }) => [name, rest]),
    );
  /** What the app shows of a budget. */
  const reads = async (budgetId: string) => {
    const out: Record<string, unknown> = {};
    for (const name of [
      'budget_accounts_list', 'budget_transactions_list', 'budget_payees_list', 'budget_categories_list', 'budget_duplicates_list',
      'budget_transfer_suggestions_list', 'budget_transfer_payees_list', 'budget_transfers_assignments_list', 'budget_assignments_list', 'budget_export', 'categorize_queue_list',
    ]) out[name] = await ok(name, { budget_id: budgetId });
    return out;
  };

  test('neither a sync nor a re-import brings them back, and they show nowhere', async () => {
    const budgetId = (await ok('budget_create', { name: 'Movidas' })).id as string;
    const accountIds: Record<string, string> = {};
    for (const name of ['Corrente', 'Dinheiro', 'Antiga', 'Nova']) accountIds[name] = (await ok('budget_accounts_create', { budget_id: budgetId, name, type: 'checking' })).id;
    connection = (
      await connectionStore.upsertConnection({ userId: user.id, provider: 'pluggy', externalId: `item-${newId()}`, clientUserId: user.id, status: 'connected', environment: 'production' })
    ).id;
    await link(budgetId, accountIds.Corrente!, MAIN);
    await link(budgetId, accountIds.Antiga!, SECOND);
    bank = {
      [MAIN]: [
        row(MAIN, 'stays', -10_000), row(MAIN, 'moved', -20_000), row(MAIN, 'moved-deleted', -40_000), row(MAIN, 'moved-split', -50_000),
        row(MAIN, 'moved-card', -60_000, { card: true }), row(MAIN, 'moved-old', -70_000, { date: day(-200) }),
      ],
      // The other side of 'moved' by amount: a pair the matcher would offer or make if the carried row counted.
      [SECOND]: [row(SECOND, 'relinked', 20_000), row(SECOND, 'relinked-deleted', -90_000)],
    };
    expect((await pull(false)).added).toBe(8);
    const idOf = (id: string) => rowId(budgetId, id);
    await pool.query('UPDATE transactions SET transfer_transaction_id = NULL, transfer_account_id = NULL WHERE budget_id = $1', [budgetId]);
    const group = (await ok('budget_groups_list', { budget_id: budgetId }))[0].id;
    const category = (await ok('budget_categories_create', { budget_id: budgetId, group_id: group, name: 'Mercado', sort_order: 0 })).id;
    const split = await idOf('moved-split');
    await pool.query('INSERT INTO subtransactions (budget_id, transaction_id, amount, category_id) VALUES ($1, $2, -20000, $3), ($1, $2, -30000, $3)', [budgetId, split, category]);
    for (const id of ['moved', 'moved-deleted', 'moved-split', 'moved-card', 'moved-old'])
      await ok('budget_transactions_update', { id: await idOf(id), budget_id: budgetId, patch: { account_id: accountIds.Dinheiro } });
    for (const id of ['moved-deleted', 'relinked-deleted']) await ok('budget_transactions_delete', { id: await idOf(id), budget_id: budgetId });
    await link(budgetId, accountIds.Antiga!, null);
    await link(budgetId, accountIds.Nova!, SECOND);

    const before = await accounts(budgetId);
    expect(before.Dinheiro.ids).toHaveLength(4);
    const fresh = (await ok('budget_fresh_start', { budget_id: budgetId })).created.id as string;
    expect(await accounts(budgetId)).toEqual(before);

    const empty = { balance: 0, total: 0, ids: [] };
    const expected = { Corrente: { balance: -10_000, total: -10_000, ids: ['pluggy:stays'] }, Dinheiro: empty, Antiga: empty, Nova: empty };
    expect(await accounts(fresh)).toEqual(expected);
    for (const reimport of [false, true, false]) {
      expect(await pull(reimport)).toMatchObject({ added: 0, updated: 0, deleted: 0, blocked: 0, failed: 0 });
      expect(await accounts(fresh)).toEqual(expected);
    }
    // A row the old budget did not have still arrives.
    bank[SECOND]!.push(row(SECOND, 'new', -5_000));
    expect((await pull(false)).added).toBe(1);
    expect((await accounts(fresh)).Nova).toEqual({ balance: -5_000, total: -5_000, ids: ['pluggy:new'] });

    // Nothing the app shows depends on the carried rows: without them every read says the same.
    const shown = await reads(fresh);
    const gone = await pool.query(
      `DELETE FROM transactions t USING accounts a WHERE a.id = t.account_id AND t.budget_id = $1 AND a.name IN ('Dinheiro', 'Antiga') RETURNING t.deleted`,
      [fresh],
    );
    expect(gone.rows).toEqual(Array(7).fill({ deleted: true }));
    expect(await reads(fresh)).toEqual(shown);
  }, 60_000);

  test('the history of an account linked again is paired with the transfers that waited for it, also by a re-import', async () => {
    const budgetId = (await ok('budget_create', { name: 'Esperando' })).id as string;
    const ids: Record<string, string> = {};
    for (const [name, type] of [['Corrente', 'checking'], ['Reserva', 'savings']] as const) ids[name] = (await ok('budget_accounts_create', { budget_id: budgetId, name, type })).id;
    connection = (
      await connectionStore.upsertConnection({ userId: user.id, provider: 'pluggy', externalId: `item-${newId()}`, clientUserId: user.id, status: 'connected', environment: 'production' })
    ).id;
    const [A, B] = [`a-${newId()}`, `b-${newId()}`];
    await link(budgetId, ids.Corrente!, A);
    await link(budgetId, ids.Reserva!, B);
    const [recent, old] = [{ date: day(-3) }, { date: day(-100) }];
    const moved = (account: string, id: string, amount: number, over: object) => {
      const txn = row(account, id, amount, over);
      return { ...txn, raw: { ...(txn.raw as object), category: 'Transfers' } };
    };
    bank = { [A]: [moved(A, 'out', -30_000, recent), moved(A, 'out-old', -40_000, old)], [B]: [moved(B, 'in', 30_000, recent), moved(B, 'in-old', 40_000, old), row(B, 'spent', -7_000)] };
    expect((await pull(false)).added).toBe(5);
    for (const [out, into] of [['out', 'in'], ['out-old', 'in-old']] as const)
      if (!(await pool.query('SELECT transfer_transaction_id AS id FROM transactions WHERE id = $1', [await rowId(budgetId, out)])).rows[0].id)
        await ok('budget_transfers_link', { budget_id: budgetId, links: [{ transaction_id: await rowId(budgetId, out), counterpart_id: await rowId(budgetId, into) }] });
    await link(budgetId, ids.Reserva!, null);
    const before = await accounts(budgetId);

    const fresh = (await ok('budget_fresh_start', { budget_id: budgetId })).created.id as string;
    expect((await accounts(fresh)).Reserva).toEqual({ balance: 0, total: 0, ids: [] });
    await link(fresh, (await pool.query(`SELECT id FROM accounts WHERE budget_id = $1 AND name = 'Reserva'`, [fresh])).rows[0].id, B);
    const pairs = async () =>
      (await pool.query(`SELECT t.import_id AS a, o.import_id AS b FROM transactions t JOIN transactions o ON o.id = t.transfer_transaction_id AND o.transfer_transaction_id = t.id WHERE t.budget_id = $1 AND t.amount < 0 ORDER BY 1`, [fresh])).rows;
    for (const reimport of [false, true, false]) {
      await pull(reimport);
      expect(await pairs()).toEqual([{ a: 'pluggy:out', b: 'pluggy:in' }, { a: 'pluggy:out-old', b: 'pluggy:in-old' }]);
      expect(await accounts(fresh)).toEqual(before);
    }
  }, 60_000);

  test('an account unlinked before it and linked again in the new budget gets its history back, without the deleted row', async () => {
    const budgetId = (await ok('budget_create', { name: 'Religada' })).id as string;
    const accountId = (await ok('budget_accounts_create', { budget_id: budgetId, name: 'Poupança', type: 'savings' })).id as string;
    connection = (
      await connectionStore.upsertConnection({ userId: user.id, provider: 'pluggy', externalId: `item-${newId()}`, clientUserId: user.id, status: 'connected', environment: 'production' })
    ).id;
    await link(budgetId, accountId, THIRD);
    bank = { [THIRD]: [row(THIRD, 'salary', 500_000, { date: day(-200) }), row(THIRD, 'rent', -50_000), row(THIRD, 'food', -20_000), row(THIRD, 'wrong', -80_000)] };
    expect((await pull(false)).added).toBe(4);
    await ok('budget_transactions_delete', { id: await rowId(budgetId, 'wrong'), budget_id: budgetId });
    await link(budgetId, accountId, null);
    const before = await accounts(budgetId);
    expect(before['Poupança'].balance).toBe(430_000);

    const fresh = (await ok('budget_fresh_start', { budget_id: budgetId })).created.id as string;
    expect(await accounts(fresh)).toEqual({ 'Poupança': { balance: 0, total: 0, ids: [] } });
    const again = (await pool.query('SELECT id FROM accounts WHERE budget_id = $1', [fresh])).rows[0].id as string;
    await link(fresh, again, THIRD);
    bank[THIRD]!.push(row(THIRD, 'new', -3_000));

    // A sync reads the last 30 days, a re-import everything.
    expect(await pull(false)).toMatchObject({ added: 3, skipped_deleted: 1, failed: 0 });
    expect((await accounts(fresh))['Poupança'].balance).toBe(-73_000);
    expect(await pull(true)).toMatchObject({ added: 1, skipped_deleted: 1, failed: 0 });
    const whole = { balance: 427_000, total: 427_000, ids: ['pluggy:food', 'pluggy:new', 'pluggy:rent', 'pluggy:salary'] };
    expect((await accounts(fresh))['Poupança']).toEqual(whole);
    expect(await pull(true)).toMatchObject({ added: 0, updated: 0, deleted: 0, failed: 0 });
    expect((await accounts(fresh))['Poupança']).toEqual(whole);
    expect(await accounts(budgetId)).toEqual(before);
  }, 60_000);
});
