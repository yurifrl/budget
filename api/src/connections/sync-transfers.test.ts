/**
 * Transfers between own accounts through the sync path (budget-mit6): PIX
 * between two checking accounts, ordinal pairing of repeats with Pluggy hints,
 * a payee "treat as transfer" rule whose other side arrives on a later sync,
 * and idempotent backfill.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';

import { ledger } from '../budget';
import { pool } from '../core/db';
import { dbReady } from '../core/test-gate';
import * as store from './store';
import { syncConnectionTransactions } from './sync';
import type { AggregatedTransaction, BankAggregator } from './types';
import { newId } from '@shared/id';

const PROVIDER = 'pluggy';
const userId = newId();
const budgetId = newId();
const itau = newId();
const nubank = newId();
const EXT_ITEM = `up-item-mit6-${userId}`;
const EXT_ITAU = 'up-acc-mit6-itau';
const EXT_NU = 'up-acc-mit6-nubank';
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
suite('connections sync links transfers between own accounts', () => {
  beforeAll(async () => {
    await pool.query(
      `INSERT INTO users (id, google_sub, email, role, status) VALUES ($1,$2,'mit6-sync@syscd.local','user','active')`,
      [userId, userId],
    );
    await pool.query('INSERT INTO budgets (id, name, owner_user_id) VALUES ($1,$2,$3)', [budgetId, 'mit6-sync', userId]);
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

  test('a PIX between two own checking accounts is linked, and re-syncs leave it as is', async () => {
    await reset();
    upstream = {
      [EXT_ITAU]: [txn(EXT_ITAU, 'i1', -3_000_000, 'Pix enviado Yuri freire lima', SAME_PERSON)],
      [EXT_NU]: [txn(EXT_NU, 'n1', 3_000_000, 'Transferência Recebida|YURI FREIRE LIMA', SAME_PERSON)],
    };
    await sync();
    const first = await rows();
    const out = first.find((r) => r.account_id === itau);
    const inn = first.find((r) => r.account_id === nubank);
    expect(out).toMatchObject({ transfer_account_id: nubank, transfer_transaction_id: inn.id, payee: 'Transfer : Nubank Conta', method: 'auto' });
    expect(inn).toMatchObject({ transfer_account_id: itau, transfer_transaction_id: out.id, payee: 'Transfer : Itau Conta', method: 'auto' });
    expect(out.import_payee_name).toBe('Pix enviado Yuri freire lima');
    await sync();
    await sync();
    expect(await rows()).toEqual(first);
  });

  test('repeated equal amounts on the same days pair in bank-time order when Pluggy says transfer', async () => {
    await reset();
    const d = daysAgo(3);
    upstream = {
      [EXT_ITAU]: [
        txn(EXT_ITAU, 'i2', -100_000, 'Pix enviado', { ...PIX, date: `${d}T09:00:00Z` }, d),
        txn(EXT_ITAU, 'i3', -100_000, 'Pix enviado', { ...PIX, date: `${d}T15:00:00Z` }, d),
      ],
      [EXT_NU]: [
        txn(EXT_NU, 'n2', 100_000, 'Transferência Recebida', { ...PIX, date: `${d}T09:00:04Z` }, d),
        txn(EXT_NU, 'n3', 100_000, 'Transferência Recebida', { ...PIX, date: `${d}T15:00:02Z` }, d),
      ],
    };
    await sync();
    const all = await rows();
    const id = (imp: string) => all.find((r) => r.import_id.endsWith(imp)).id;
    expect(all.find((r) => r.id === id('i2')).transfer_transaction_id).toBe(id('n2'));
    expect(all.find((r) => r.id === id('i3')).transfer_transaction_id).toBe(id('n3'));
  });

  test('a row the last answer lacked is not linked by itself; it is once the bank sends it again, or after a week without a second answer (budget-2qhi)', async () => {
    await reset();
    const out = txn(EXT_ITAU, 'i9', -3_000_000, 'Pix enviado Yuri freire lima', { ...SAME_PERSON, accountId: EXT_ITAU });
    const rest = txn(EXT_ITAU, 'i10', -1_230, 'Padaria', { accountId: EXT_ITAU });
    upstream = { [EXT_ITAU]: [out, rest], [EXT_NU]: [] };
    await sync();
    upstream = { [EXT_ITAU]: [rest], [EXT_NU]: [txn(EXT_NU, 'n9', 3_000_000, 'Transferência Recebida|YURI FREIRE LIMA', SAME_PERSON)] };
    expect(await sync()).toMatchObject({ added: 1, deleted: 0, kept_missing: 1 });
    const linked = async () => (await rows()).filter((r) => r.transfer_transaction_id != null).map((r) => r.import_id.split(':')[1]).sort();
    expect(await linked()).toEqual([]);
    // Nothing settles it any more, as when its account is no longer linked. What any later sync or file import does then:
    const linkAfter = async (days: number) => {
      const client = await pool.connect();
      try {
        await client.query('begin');
        await client.query("update connection_transactions set missing_since = now() - make_interval(days => $1) where missing_since is not null", [days]);
        await ledger.linkTransfers(client, budgetId);
        const found = (await client.query('select count(*)::int as n from transactions where budget_id = $1 and transfer_transaction_id is not null', [budgetId])).rows[0].n;
        await client.query('rollback');
        return found;
      } finally {
        client.release();
      }
    };
    expect([await linkAfter(6), await linkAfter(8)]).toEqual([0, 2]);
    upstream[EXT_ITAU] = [out, rest];
    await sync();
    expect(await linked()).toEqual(['i9', 'n9']);
  });

  test('a payee transfer answer: the row waits for its other side, which links on a later sync', async () => {
    await reset();
    upstream = { [EXT_ITAU]: [txn(EXT_ITAU, 'i4', -350_000, 'Pix enviado Yuri freire lima', { category: 'Transfers' })], [EXT_NU]: [] };
    // The answer exists before the row is imported.
    await pool.query(
      `INSERT INTO payees (budget_id, name, transfer_rule) VALUES ($1, 'Pix enviado Yuri freire lima', 'account')
       ON CONFLICT (budget_id, name) DO UPDATE SET transfer_rule = 'account'`,
      [budgetId],
    );
    await sync();
    expect((await rows()).every((r) => r.transfer_transaction_id == null)).toBe(true);
    // The other side is a different, edited-looking text (no evidence): the answer still links it.
    upstream[EXT_NU] = [txn(EXT_NU, 'n4', 350_000, 'TED recebido', {})];
    await sync();
    const linked = await rows();
    expect(linked).toHaveLength(2);
    expect(linked.every((r) => r.transfer_transaction_id != null && r.method === 'rule')).toBe(true);
  });
});
