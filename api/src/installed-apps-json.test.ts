/**
 * Installed apps read the original JSON from three answers: `metadata` on the payee cards and on the group preview, `import.raw`
 * on the transaction. The iOS app 2026.12.28 groups the cards by it and makes and removes rules from its exact text, so it is
 * served as stored until the JSON is dropped (budget-wsl8).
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
/** The shapes the old app takes apart. */
const ROWS: Record<string, { raw?: Record<string, unknown>; file?: Record<string, unknown> }> = {
  'both sides, with branch and account': {
    raw: { id: 'x', description: 'PIX', paymentData: { payer: OWNER, receiver: { ...OWNER, name: 'Loja', documentNumber: { value: '54.066.665/0001-27' }, branchNumber: '0001', accountNumber: '10946-6' } } },
  },
  'the owner on both sides': { raw: { description: 'PIX', paymentData: { payer: OWNER, receiver: OWNER } } },
  'a file row': { file: { source: 'contabilizei', description: 'PAG ANA', counterparty: { document: '054.066.665-27', agency: null, account: null, name: 'Ana ' } } },
  'no JSON': {},
};

describe.skipIf(!dbReady)('the original JSON for installed apps', () => {
  const ids = new Map<string, string>();
  const expected = (id: string) => {
    const { raw, file } = ROWS[[...ids].find(([, v]) => v === id)![0]]!;
    return raw ?? file ?? null;
  };
  beforeAll(async () => {
    b = await newBudget('installed-apps');
    const other = await newAccount(b.budgetId, 'Other');
    for (const [name, { raw, file }] of Object.entries(ROWS)) {
      const payeeId = await newPayee(b.budgetId, `Payee of ${name}`);
      const n = ids.size;
      const row = { budgetId: b.budgetId, date: '2026-12-10', payeeId, importPayeeName: `Payee of ${name}` };
      const id = await newTransaction({ ...row, accountId: b.accountId, amount: -(1000 + n), rawPayload: raw ?? null });
      if (file) await pool.query('update transactions set metadata = $2 where id = $1', [id, JSON.stringify(file)]);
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
      expect({ name, metadata: row.metadata }).toEqual({ name, metadata: expected(id) });
      expect(row).toHaveProperty('bank_text');
    }
  });

  test('on every payment of a group preview', async () => {
    for (const [name, { raw, file }] of Object.entries(ROWS)) {
      // Another payee without an other side: the preview leaves out what the Transfers page has.
      const payee = `Alone ${name}`;
      const id = await newTransaction({ budgetId: b.budgetId, accountId: b.accountId, date: '2026-06-10', amount: -77_000, payeeId: await newPayee(b.budgetId, payee), importPayeeName: payee, rawPayload: raw ?? null });
      if (file) await pool.query('update transactions set metadata = $2 where id = $1', [id, JSON.stringify(file)]);
      const draft = { budget_id: b.budgetId, name: payee, rules: [{ match_type: 'is', condition: payee }], payee_names: [payee] };
      const res = await op('categorize_group_preview', draft);
      expect(res.status, JSON.stringify(res.json)).toBe(200);
      expect((res.json as { rows: { id: string; metadata: unknown }[] }).rows.map((r) => [name, r.id, r.metadata])).toEqual([[name, id, raw ?? file ?? null]]);
    }
  });

  test('on the transaction, as `import.raw`: only what a bank sent', async () => {
    for (const [name, id] of ids) {
      const res = await op('budget_transactions_get', { budget_id: b.budgetId, id });
      expect(res.status).toBe(200);
      const { import: imported } = res.json as { import: { raw: unknown; last_synced_payload: unknown } | null };
      expect([name, imported?.raw ?? null]).toEqual([name, ROWS[name]!.raw ?? null]);
      if (imported) expect(imported.last_synced_payload).toBeObject();
    }
  });
});
