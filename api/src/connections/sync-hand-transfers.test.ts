/**
 * Transfers entered by hand and the bank's own rows of them, through the real entry, sync and matcher: what the possible duplicates
 * offer, and that a decision holds in the next sync. DB-gated.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';

import { pool } from '../core/db';
import { dbReady } from '../core/test-gate';
import * as store from './store';
import { syncConnectionTransactions } from './sync';
import type { AggregatedTransaction, BankAggregator } from './types';
import { newId } from '@shared/id';
import { Hono } from 'hono';
import budget from '../budget';
import { contracts } from '../catalog';
import { makeOpCaller } from '../core/test-op';
import { httpOnError } from '../core/validate';
import type { IdentityUser } from '../user';

const PROVIDER = 'pluggy';
const userId = newId();
const budgetId = newId();
const itau = newId();
const nubank = newId();
const EXT_ITEM = `up-item-ylp1-${userId}`;
const EXT_ITAU = 'up-acc-ylp1-itau';
const EXT_NU = 'up-acc-ylp1-nubank';
const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);

let upstream: Record<string, AggregatedTransaction[]> = {};
const txn = (
  acc: string,
  id: string,
  milli: number,
  description: string,
  raw: Record<string, unknown> = {},
  date = daysAgo(1),
): AggregatedTransaction => ({
  externalId: id,
  externalAccountId: acc,
  description,
  amount: milli,
  cleared: true,
  date,
  currencyCode: null,
  raw: { id, date: `${date}T12:00:00.000Z`, ...raw },
});
const SAME_PERSON = { category: 'Same person transfer', operationType: 'PIX' };
const PIX = { category: 'Transfer - PIX', operationType: 'PIX' };
const aggregator = {
  environment: 'production',
  listTransactions: async (acc: string) => ({ transactions: (upstream[acc] ?? []).map((t) => ({ ...t })), hasMore: false }),
  fetchInstitution: async () => null,
} as unknown as BankAggregator;
let connId = '';
const sync = () => syncConnectionTransactions({ userId, connectionId: connId, aggregator, ignoreWatermark: true });

const rows = async () =>
  (
    await pool.query(
      `SELECT t.id, t.account_id, t.amount::int AS amount, t.import_id, t.import_payee_name,
              t.transfer_account_id, t.transfer_transaction_id, p.name AS payee, l.method
       FROM transactions t LEFT JOIN payees p ON p.id = t.payee_id
       LEFT JOIN transfer_links l ON l.transaction_id = t.id
       WHERE t.budget_id = $1 AND NOT t.deleted ORDER BY t.account_id, t.import_id`,
      [budgetId],
    )
  ).rows;
const reset = async () => {
  await pool.query('DELETE FROM transactions WHERE budget_id = $1', [budgetId]);
  await pool.query('DELETE FROM connection_transactions WHERE budget_id = $1', [budgetId]);
  await pool.query('UPDATE payees SET transfer_rule = NULL WHERE budget_id = $1', [budgetId]);
};

const suite = dbReady ? describe : describe.skip;
suite('a transfer entered by hand and the bank rows of it', () => {
  beforeAll(async () => {
    await pool.query(
      `INSERT INTO users (id, google_sub, email, role, status) VALUES ($1,$2,'ylp1-sync@syscd.local','user','active')`,
      [userId, userId],
    );
    await pool.query('INSERT INTO budgets (id, name, owner_user_id) VALUES ($1,$2,$3)', [budgetId, 'ylp1-sync', userId]);
    await pool.query(
      `INSERT INTO accounts (id, budget_id, name, type, account_group) VALUES
       ($1,$3,'Itau Conta','checking','CASH'),($2,$3,'Nubank Conta','checking','CASH')`,
      [itau, nubank, budgetId],
    );
    const c = await store.upsertConnection({
      userId,
      provider: PROVIDER,
      externalId: EXT_ITEM,
      clientUserId: `cu-${userId}`,
      status: 'connected',
      environment: 'production',
    });
    connId = c.id;
    // One connection, two banks: the account labels tell them apart (budget-zkts:
    // checking to checking pairs only across banks; the same connection
    // without labels would count as one bank).
    await pool.query('UPDATE accounts SET connection_id = $1, external_account_id = $2, institution = $4 WHERE id = $3', [connId, EXT_ITAU, itau, 'itau']);
    await pool.query('UPDATE accounts SET connection_id = $1, external_account_id = $2, institution = $4 WHERE id = $3', [
      connId,
      EXT_NU,
      nubank,
      'Nu Pagamentos S.A.',
    ]);
  });
  afterAll(async () => {
    await pool.query('DELETE FROM budgets WHERE id = $1', [budgetId]);
    await pool.query('DELETE FROM users WHERE id = $1', [userId]);
  });

  const app = new Hono();
  app.onError(httpOnError);
  app.use('*', (c, next) => {
    c.set('user', { id: userId, email: 'ylp1-sync@syscd.local', googleSub: null, role: 'user', status: 'active' } satisfies IdentityUser);
    return next();
  });
  app.route('/', budget);
  const op = makeOpCaller(app, contracts);
  const enter = async (date: string) => {
    const res = await op('budget_transactions_create', { budget_id: budgetId, txn: { account_id: itau, date, outflow: 50_000, inflow: 0, payee: 'Transfer : Nubank Conta', category_id: null, memo: '', cleared: 'cleared', approved: true, flag: null, repeat: 'never' } });
    expect(res.status, JSON.stringify(res.json)).toBeLessThan(300);
  };
  const balances = async () =>
    (await pool.query('SELECT name, (cleared_balance + uncleared_balance)::int AS balance FROM accounts WHERE budget_id = $1 ORDER BY name', [budgetId])).rows;

  const ok = async (name: string, input: Record<string, unknown> = {}) => {
    const res = await op(name, { budget_id: budgetId, ...input });
    expect(res.status, `${name} ${JSON.stringify(res.json)}`).toBeLessThan(300);
    return res.json;
  };
  const clear = async () => {
    await reset();
    await pool.query('UPDATE accounts SET cleared_balance = 0, uncleared_balance = 0 WHERE budget_id = $1', [budgetId]);
    await ok('budget_payees_list');
    upstream = {};
  };
  const ONCE = [{ name: 'Itau Conta', balance: -50_000 }, { name: 'Nubank Conta', balance: 50_000 }];

  test('one bank imports its side (budget-ylp1): keep the bank row, and the next syncs change nothing', async () => {
    for (const before of [true, false]) {
      await clear();
      if (before) await enter(daysAgo(8));
      upstream = { [EXT_ITAU]: [txn(EXT_ITAU, 'i9', -50_000, 'Pix enviado Ana Exemplo', SAME_PERSON, daysAgo(2))] };
      await sync();
      if (!before) await enter(daysAgo(8));
      const pairs = await ok('budget_duplicates_list');
      expect(pairs).toMatchObject([{ source: 'by_hand', account_name: 'Itau Conta', days_apart: 6 }]);
      const step = await ok('budget_duplicates_keep_bank_row', { reconciliation_id: pairs[0].reconciliation.transaction_id, bank_transaction_id: pairs[0].bank.transaction_id });
      expect(await balances()).toEqual(ONCE);
      const kept = await rows();
      expect(kept).toHaveLength(2);
      for (let i = 0; i < 2; i++) {
        await sync();
        expect([await rows(), await balances(), await ok('budget_duplicates_list')]).toEqual([kept, ONCE, []]);
      }
      expect(await ok('budget_duplicates_undo', step)).toEqual({ undone: true, reason: null });
      await sync();
      expect([(await rows()).length, (await ok('budget_duplicates_list')).length]).toEqual([3, 1]);
    }
  });
});
