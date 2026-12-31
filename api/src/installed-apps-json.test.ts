/**
 * Installed apps read the original JSON of a row from three answers: `metadata` on the payee cards and on the group preview,
 * `import.raw` on the transaction. It is no longer stored (budget-wsl8). Those apps take null for "nothing sent": iOS 2026.12.28
 * checks `row.metadata` before it reads a key, and 2026.12.30 shows the original data only when there is some. The rest of the
 * answers stays, and what the bank said is in `bank_record`.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Hono } from 'hono';

import { contracts } from '@shared/contracts/budget';
import { contracts as categorizeContracts } from '@shared/contracts/categorize';

import budget from './budget';
import categorize from './categorize/router';
import { cleanupFixtures, newAccount, newBudget, newPayee, newTransaction, type BudgetFixture } from './categorize/testing';
import { pool } from './core/db';
import { dbReady } from './core/test-gate';
import { makeOpCaller } from './core/test-op';
import { httpOnError } from './core/validate';
import type { IdentityUser } from './user';

let b: BudgetFixture;
const app = new Hono();
app.onError(httpOnError);
app.use('*', (c, next) => {
  c.set('user', { id: b.userId, email: 'm3bj@syscd.local', googleSub: null, role: 'user', status: 'active' } satisfies IdentityUser);
  return next();
});
app.route('/', budget);
app.route('/categorize', categorize);
const op = makeOpCaller(app, [...contracts, ...categorizeContracts]);

const OWNER = { name: 'ANA  LIMA', documentNumber: { type: 'CPF', value: '***.456.788-**' }, branchNumber: '1', accountNumber: '00555-1' };
const ROWS: Record<string, Record<string, unknown> | null> = {
  'a bank row': { id: 'x', description: 'PIX', paymentData: { payer: OWNER, receiver: { ...OWNER, name: 'Loja', documentNumber: { value: '54.066.665/0001-27' } } } },
  'a row typed by hand': null,
};

describe.skipIf(!dbReady)('what installed apps read in place of the original JSON', () => {
  const ids = new Map<string, string>();
  beforeAll(async () => {
    b = await newBudget('installed-apps');
    const other = await newAccount(b.budgetId, 'Other');
    for (const [name, raw] of Object.entries(ROWS)) {
      const payeeId = await newPayee(b.budgetId, `Payee of ${name}`);
      const n = ids.size;
      const row = { budgetId: b.budgetId, date: '2026-12-10', payeeId, importPayeeName: `Payee of ${name}` };
      const id = await newTransaction({ ...row, accountId: b.accountId, amount: -(1000 + n), rawPayload: raw });
      ids.set(name, id);
      // Its other side, so that the row is on a card.
      await newTransaction({ ...row, payeeId: null, accountId: other, amount: 1000 + n });
    }
  });
  afterAll(cleanupFixtures);

  test('on every row of the Transfers cards', async () => {
    const res = await op('budget_transfer_payees_list', { budget_id: b.budgetId });
    expect(res.status).toBe(200);
    const rows = (res.json as { rows: { transaction_id: string; metadata: unknown; amount: number; bank_text: string | null }[] }[]).flatMap((group) => group.rows);
    for (const [name, id] of ids) {
      const row = rows.find((r) => r.transaction_id === id)!;
      expect([name, row.metadata]).toEqual([name, null]);
      expect(row).toHaveProperty('bank_text');
    }
  });

  test('on every payment of a group preview: no key, which those apps read as null', async () => {
    // Another payee without an other side: the preview leaves out what the Transfers page has.
    const id = await newTransaction({ budgetId: b.budgetId, accountId: b.accountId, date: '2026-06-10', amount: -77_000, payeeId: await newPayee(b.budgetId, 'Alone'), importPayeeName: 'Alone', rawPayload: ROWS['a bank row'] });
    const draft = { budget_id: b.budgetId, name: 'Alone', rules: [{ match_type: 'is', condition: 'Alone' }], payee_names: ['Alone'] };
    const res = await op('categorize_group_preview', draft);
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    const { rows } = res.json as { rows: { id: string; metadata?: unknown; bank_fields: unknown }[] };
    expect(rows.map((r) => [r.id, r.metadata ?? null])).toEqual([[id, null]]);
    expect(rows[0]!.bank_fields).toBeObject();
  });

  test('on the transaction, as `import.raw`', async () => {
    const get = async (name: string) => {
      const res = await op('budget_transactions_get', { budget_id: b.budgetId, id: ids.get(name)! });
      expect(res.status).toBe(200);
      return res.json as { import: Record<string, unknown> | null; bank_record: { receiver: unknown } | null };
    };
    const synced = await get('a bank row');
    expect(synced.import).toHaveProperty('raw', null);
    expect(synced.import!.last_synced_payload).toBeObject();
    expect(synced.bank_record!.receiver).toMatchObject({ name: 'Loja' });
    expect((await get('a row typed by hand')).import).toBeNull();
  });
});
