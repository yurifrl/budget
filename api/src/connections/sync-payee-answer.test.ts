/**
 * Payee standing category answers on bank sync (budget-oe8f): a freshly synced
 * uncategorized outflow whose payee has a live category answer takes that
 * category; inflows and payees without an answer stay waiting; a re-sync of the
 * same rows keeps the category (the shadow payload ignores category_id).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';

import { pool } from '../core/db';
import { dbReady } from '../core/test-gate';
import * as store from './store';
import { syncConnectionTransactions } from './sync';
import type { AggregatedTransaction, BankAggregator } from './types';
import { newId } from '@shared/id';

const PROVIDER = 'testprovider-payee-answer';
const userId = newId();
const budgetId = newId();
const accountId = newId();
const EXTERNAL_ACCOUNT = 'up-acc-payee-answer-1';
const EXTERNAL_ITEM = 'up-item-payee-answer-1';
const today = () => new Date().toISOString().slice(0, 10);

let upstream: AggregatedTransaction[] = [];
const aggregator = {
  environment: 'production',
  createConnectToken: async () => ({ token: 't', clientId: 'c', widgetUrl: 'https://widget.example' }),
  listExternalAccounts: async () => [],
  fetchInstitution: async () => null,
  getItemState: async () => ({ status: 'connected' as const, lastUpdatedAt: null }),
  listTransactions: async () => ({ transactions: upstream.map((t) => ({ ...t })), hasMore: false }),
  deleteConnection: async () => {},
  mapWebhookDelivery: () => null,
  mapStatus: () => 'connected' as const,
  verifyWebhookHeaders: () => false,
} as unknown as BankAggregator;

const up = (externalId: string, description: string, amount: number): AggregatedTransaction => ({
  externalId,
  externalAccountId: EXTERNAL_ACCOUNT,
  description,
  amount,
  date: today(),
  currencyCode: 'BRL',
  cleared: false,
  raw: { id: externalId },
});

let connectionId = '';
const sync = () => syncConnectionTransactions({ userId, connectionId, aggregator, ignoreWatermark: true });

const categoryOf = async (externalId: string): Promise<string | null> =>
  (
    await pool.query<{ category_id: string | null }>(
      `SELECT category_id FROM transactions
        WHERE account_id = $1 AND import_id = $2 AND NOT deleted`,
      [accountId, `${PROVIDER}:${externalId}`],
    )
  ).rows[0]?.category_id ?? null;

let foodCategoryId = '';

async function cleanup() {
  await pool.query('DELETE FROM public.budgets WHERE id = $1', [budgetId]);
  await pool.query('DELETE FROM public.connections WHERE provider = $1', [PROVIDER]);
  await pool.query('DELETE FROM public.users WHERE id = $1', [userId]);
}

beforeAll(async () => {
  if (!dbReady) return;
  await cleanup();
  await pool.query(
    `INSERT INTO public.users (id, google_sub, email, role, status) VALUES ($1, $2, 'sync-payee-answer@syscd.local', 'user', 'active')`,
    [userId, userId],
  );
  await pool.query('INSERT INTO public.budgets (id, name, owner_user_id) VALUES ($1, $2, $3)', [
    budgetId,
    'sync-payee-answer',
    userId,
  ]);
  await pool.query(
    `INSERT INTO public.accounts (id, budget_id, name, type, account_group) VALUES ($1, $2, 'Checking', 'checking', 'CASH')`,
    [accountId, budgetId],
  );
  const conn = await store.upsertConnection({
    userId,
    provider: PROVIDER,
    externalId: EXTERNAL_ITEM,
    clientUserId: `cu-${userId}`,
    status: 'connected',
    environment: 'production',
  });
  connectionId = conn.id;
  await pool.query('UPDATE public.accounts SET connection_id = $1, external_account_id = $2 WHERE id = $3', [
    connectionId,
    EXTERNAL_ACCOUNT,
    accountId,
  ]);

  const group = await pool.query<{ id: string }>(
    `INSERT INTO category_groups (budget_id, name) VALUES ($1, 'Payee Answer Sync') RETURNING id`,
    [budgetId],
  );
  const food = await pool.query<{ id: string }>(
    `INSERT INTO categories (budget_id, group_id, name) VALUES ($1, $2, 'Food') RETURNING id`,
    [budgetId, group.rows[0]!.id],
  );
  foodCategoryId = food.rows[0]!.id;
  await pool.query(`INSERT INTO payees (budget_id, name, default_category_id) VALUES ($1, 'Padaria', $2), ($1, 'Mercado', NULL)`, [
    budgetId,
    foodCategoryId,
  ]);
});

afterAll(async () => {
  if (dbReady) await cleanup();
});

describe.skipIf(!dbReady)('sync: payee standing category answer fills fresh rows', () => {
  test('outflow gets the answer; inflow and payee without an answer stay waiting', async () => {
    upstream = [
      up('padaria-out', 'Padaria', -12_000),
      up('padaria-in', 'Padaria', 30_000),
      up('mercado-out', 'Mercado', -22_000),
    ];
    const result = await sync();
    expect(result.added).toBe(3);
    expect(await categoryOf('padaria-out')).toBe(foodCategoryId);
    expect(await categoryOf('padaria-in')).toBeNull();
    expect(await categoryOf('mercado-out')).toBeNull();
  });

  test('re-syncing the same rows keeps the category and changes nothing', async () => {
    const result = await sync();
    expect(result.added).toBe(0);
    expect(result.duplicates).toBe(3);
    expect(await categoryOf('padaria-out')).toBe(foodCategoryId);
    expect(await categoryOf('padaria-in')).toBeNull();
    expect(await categoryOf('mercado-out')).toBeNull();
  });
});
