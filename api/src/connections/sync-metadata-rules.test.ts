/**
 * Payee metadata rules on bank sync (budget-zywt): a rule whose condition is a jq-subset expression is evaluated on the
 * provider's raw transaction (the object the sync shadow keeps as `raw_payload`; it is not copied onto the row), and a
 * metadata rule that holds beats every text rule. Two Pluggy-shaped rows of one text: the company's CNPJ as payer decides.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';

import { pool } from '../core/db';
import { dbReady } from '../core/test-gate';
import * as store from './store';
import { syncConnectionTransactions } from './sync';
import type { AggregatedTransaction, BankAggregator } from './types';
import { newId } from '@shared/id';

const PROVIDER = 'testprovider-metadata-rules';
const userId = newId();
const budgetId = newId();
const accountId = newId();
const EXTERNAL_ACCOUNT = 'up-acc-metadata-1';
const EXTERNAL_ITEM = 'up-item-metadata-1';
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

const TEXT = 'Transferência Recebida|YURI FREIRE LIMA';
const CNPJ = '54.066.665/0001-27';
/** A Pluggy transaction: a PIX received, with the payer's document number in paymentData. */
const pluggy = (externalId: string, payerDocument: string, amount = 200_000): AggregatedTransaction => ({
  externalId,
  externalAccountId: EXTERNAL_ACCOUNT,
  description: TEXT,
  amount,
  date: today(),
  currencyCode: 'BRL',
  cleared: true,
  raw: {
    id: externalId,
    description: TEXT,
    amount: amount / 1000,
    type: 'CREDIT',
    paymentData: {
      payer: { name: 'YURI FREIRE LIMA', documentNumber: { type: payerDocument.length > 14 ? 'CNPJ' : 'CPF', value: payerDocument } },
      receiver: { name: 'YURI FREIRE LIMA', documentNumber: { type: 'CPF', value: '397.004.978-44' } },
      paymentMethod: 'PIX',
    },
  },
});

let connectionId = '';
let empresaPayee = '';
let yuriPayee = '';
const sync = () => syncConnectionTransactions({ userId, connectionId, aggregator, ignoreWatermark: true });

const row = async (externalId: string) =>
  (
    await pool.query<{ payee_id: string | null; import_payee_name: string | null; metadata: unknown; payload: { payee: string } }>(
      `SELECT t.payee_id, t.import_payee_name, t.metadata, s.last_synced_payload AS payload
         FROM transactions t JOIN connection_transactions s ON s.transaction_id = t.id
        WHERE t.account_id = $1 AND t.import_id = $2 AND NOT t.deleted`,
      [accountId, `${PROVIDER}:${externalId}`],
    )
  ).rows[0]!;

async function cleanup() {
  await pool.query('DELETE FROM public.budgets WHERE id = $1', [budgetId]);
  await pool.query('DELETE FROM public.connections WHERE provider = $1', [PROVIDER]);
  await pool.query('DELETE FROM public.users WHERE id = $1', [userId]);
}

beforeAll(async () => {
  if (!dbReady) return;
  await cleanup();
  await pool.query(
    `INSERT INTO public.users (id, google_sub, email, role, status) VALUES ($1, $2, 'sync-metadata@syscd.local', 'user', 'active')`,
    [userId, userId],
  );
  await pool.query('INSERT INTO public.budgets (id, name, owner_user_id) VALUES ($1, $2, $3)', [budgetId, 'sync-metadata', userId]);
  await pool.query(`INSERT INTO public.accounts (id, budget_id, name, type, account_group) VALUES ($1, $2, 'Nubank', 'checking', 'CASH')`, [
    accountId,
    budgetId,
  ]);
  const conn = await store.upsertConnection({
    userId,
    provider: PROVIDER,
    externalId: EXTERNAL_ITEM,
    clientUserId: `cu-${userId}`,
    status: 'connected',
    environment: 'production',
  });
  connectionId = conn.id;
  await pool.query('UPDATE public.accounts SET connection_id = $1, external_account_id = $2 WHERE id = $3', [connectionId, EXTERNAL_ACCOUNT, accountId]);
  const payees = await pool.query<{ id: string; name: string }>(
    `INSERT INTO payees (budget_id, name) VALUES ($1, 'Empresa'), ($1, 'Yuri') RETURNING id, name`,
    [budgetId],
  );
  empresaPayee = payees.rows.find((p) => p.name === 'Empresa')!.id;
  yuriPayee = payees.rows.find((p) => p.name === 'Yuri')!.id;
  // The text rule is the older one: a metadata rule still wins over it.
  await pool.query(`INSERT INTO payee_renaming_rules (budget_id, payee_id, match_type, condition) VALUES ($1, $2, 'contains', 'YURI')`, [budgetId, yuriPayee]);
  await pool.query(`INSERT INTO payee_renaming_rules (budget_id, payee_id, match_type, condition) VALUES ($1, $2, 'metadata', $3)`, [
    budgetId,
    empresaPayee,
    `.paymentData.payer.documentNumber.value == "${CNPJ}"`,
  ]);
});

afterAll(async () => {
  if (dbReady) await cleanup();
});

describe.skipIf(!dbReady)('sync: payee metadata rules on the provider object', () => {
  test('the payer CNPJ rule beats the "contains YURI" text rule; the same text from a CPF payer takes the text rule', async () => {
    upstream = [pluggy('m1', CNPJ), pluggy('m2', '397.004.978-44', 150_000)];
    const result = await sync();
    expect(result.added).toBe(2);
    const m1 = await row('m1');
    expect(m1).toMatchObject({ payee_id: empresaPayee, import_payee_name: TEXT, payload: { payee: 'Empresa' } });
    // The provider object is evaluated where the shadow keeps it; the row's own metadata column stays empty.
    expect(m1.metadata).toBeNull();
    expect(await row('m2')).toMatchObject({ payee_id: yuriPayee, payload: { payee: 'Yuri' } });
  });

  test('a re-sync of the same rows changes nothing', async () => {
    const result = await sync();
    expect(result.added).toBe(0);
    expect(result.duplicates).toBe(2);
    expect((await row('m1')).payee_id).toBe(empresaPayee);
  });
});
