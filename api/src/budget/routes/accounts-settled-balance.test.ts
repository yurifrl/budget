/**
 * budget-hr6q: `accounts.settled_balance` — the figure the bank itself shows.
 * Cleared plus the pending rows the bank has already committed (a billed
 * installment, a card payment it received), leaving out a pending single
 * purchase (an authorization it has not captured). The rule is
 * `domain/settled-balance`; this file checks the route actually feeds it the
 * bank's own signals — the newest synced payload and the transfer link — and
 * that rows the balances ignore (deleted, upcoming) stay out of it too.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Hono } from 'hono';

import { contracts } from '@shared/contracts/budget';
import { pool } from '../../core/db';
import { dbReady } from '../../core/test-gate';
import { makeOpCaller } from '../../core/test-op';
import { httpOnError } from '../../core/validate';
import type { IdentityUser } from '../../user';
import budget from '..';

const user: IdentityUser = {
  id: crypto.randomUUID(),
  email: 'settled@accountsettled.test',
  googleSub: null,
  role: 'user',
  status: 'active',
};
const B = crypto.randomUUID();

const app = new Hono();
app.onError(httpOnError);
app.use('*', (c, next) => {
  c.set('user', user);
  return next();
});
app.route('/', budget);
const op = makeOpCaller(app, contracts);

type Row = {
  id: string;
  type: 'cleared' | 'uncleared';
  amount: number;
  upcoming?: boolean;
  deleted?: boolean;
  transferTo?: string;
  transferTxn?: string;
  payload?: Record<string, unknown>;
};

/** Insert one ledger row (and its synced payload) and return its id. */
async function insertRow(accountId: string, row: Row): Promise<void> {
  await pool.query(
    `INSERT INTO transactions (id, budget_id, account_id, date, amount, cleared, approved, upcoming, deleted,
                               transfer_account_id, transfer_transaction_id)
     VALUES ($1, $2, $3, '2026-11-25', $4, $5, true, $6, $7, $8, $9)`,
    [row.id, B, accountId, row.amount, row.type, row.upcoming ?? false, row.deleted ?? false, row.transferTo ?? null, row.transferTxn ?? null],
  );
  if (row.payload) {
    await pool.query(
      `INSERT INTO connection_transactions (transaction_id, budget_id, provider, external_transaction_id, raw_payload, raw_received_at)
       VALUES ($1, $2, 'pluggy', $3, $4, now())`,
      [row.id, B, `ext-${row.id}`, row.payload],
    );
  }
}

const pendingSingle = { status: 'PENDING', creditCardMetadata: { paymentType: 'SINGLE', billId: null } };
const pendingInstallment = {
  status: 'PENDING',
  creditCardMetadata: { paymentType: 'INSTALLMENT', billId: null, installmentNumber: 1, totalInstallments: 2 },
};

describe.skipIf(!dbReady)('accounts.settled_balance', () => {
  const cardId = crypto.randomUUID();
  const cashId = crypto.randomUUID();
  const manualId = crypto.randomUUID();
  const cardPaymentId = crypto.randomUUID();
  const cashPaymentId = crypto.randomUUID();

  const listed = async (id: string) => {
    const res = await op('budget_accounts_list', { budget_id: B });
    expect(res.status).toBe(200);
    return (
      res.json as { id: string; cleared_balance: number; uncleared_balance: number; settled_balance?: number }[]
    ).find((a) => a.id === id)!;
  };

  beforeAll(async () => {
    if (!dbReady) return;
    await pool.query(`DELETE FROM public.budgets WHERE owner_user_id = $1`, [user.id]);
    await pool.query(`DELETE FROM public.users WHERE email LIKE '%@accountsettled.test'`);
    await pool.query(`INSERT INTO public.users (id, email, role) VALUES ($1, $2, 'user')`, [user.id, user.email]);
    await pool.query(`INSERT INTO budgets (id, name, owner_user_id) VALUES ($1, 'settled', $2)`, [B, user.id]);
    // The bank figure exists only behind a bank link, so both synced accounts
    // carry one and the hand-entered account does not.
    const connectionId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO connections (id, user_id, provider, external_id, status, institution)
       VALUES ($1, $2, 'pluggy', $3, 'connected', 'Itau')`,
      [connectionId, user.id, `settled-${connectionId}`],
    );
    await pool.query(
      `INSERT INTO accounts (id, budget_id, name, type, account_group, on_budget, cleared_balance, uncleared_balance, connection_id)
       VALUES ($1, $2, 'Card', 'creditCard', 'CREDIT', true, -100000, -65000, $4),
              ($3, $2, 'Cash', 'checking', 'CASH', true, 0, -20000, $4),
              ($5, $2, 'Manual Card', 'creditCard', 'CREDIT', true, 0, -10000, null)`,
      [cardId, B, cashId, connectionId, manualId],
    );
    await insertRow(cardId, { id: crypto.randomUUID(), type: 'cleared', amount: -100_000 });
    await insertRow(cardId, { id: crypto.randomUUID(), type: 'uncleared', amount: -30_000, payload: pendingSingle });
    await insertRow(cardId, { id: crypto.randomUUID(), type: 'uncleared', amount: -50_000, payload: pendingInstallment });
    // Hand-entered: no bank payload, so nothing the bank committed. Same for
    // the unlinked account's row, which is not even asked for a bank figure.
    await insertRow(cardId, { id: crypto.randomUUID(), type: 'uncleared', amount: -5_000 });
    await insertRow(manualId, { id: crypto.randomUUID(), type: 'uncleared', amount: -10_000 });
    // A card payment: two linked legs, the card side a credit, and only the
    // card side carries the bank payload.
    await insertRow(cardId, {
      id: cardPaymentId,
      type: 'uncleared',
      amount: 20_000,
      transferTo: cashId,
      transferTxn: cashPaymentId,
      payload: pendingSingle,
    });
    await insertRow(cashId, { id: cashPaymentId, type: 'uncleared', amount: -20_000, transferTo: cardId, transferTxn: cardPaymentId });
    // Rows the cached balances ignore, so the settled figure ignores them too.
    await insertRow(cardId, { id: crypto.randomUUID(), type: 'uncleared', amount: -999_000, upcoming: true, payload: pendingInstallment });
    await insertRow(cardId, { id: crypto.randomUUID(), type: 'uncleared', amount: -888_000, deleted: true, payload: pendingInstallment });
  });

  afterAll(async () => {
    if (dbReady) await pool.query(`DELETE FROM public.budgets WHERE owner_user_id = $1`, [user.id]);
    if (dbReady) await pool.query(`DELETE FROM public.users WHERE email LIKE '%@accountsettled.test'`);
  });

  test('the card counts the pending installment and the payment, not the hand-entered or single rows', async () => {
    const card = await listed(cardId);
    // -100.000 cleared + -50.000 installment + 20.000 payment; the -30.000
    // pending single purchase and the -5.000 hand-entered row stay out.
    expect(card.settled_balance).toBe(-130_000);
    expect(card.cleared_balance).toBe(-100_000);
    expect(card.uncleared_balance).toBe(-65_000);
  });

  test('a transfer leg counts when the bank payload came down on its peer', async () => {
    expect((await listed(cashId)).settled_balance).toBe(-20_000);
  });

  test('an account with no bank link has no bank figure — the field is absent, never faked', async () => {
    expect((await listed(manualId)).settled_balance).toBeUndefined();
  });

  test('create and update answer the same row shape, absent field included', async () => {
    const created = await op('budget_accounts_create', { budget_id: B, name: 'Fresh Card', type: 'creditCard' });
    expect(created.status).toBe(201);
    expect(created.json.settled_balance).toBeUndefined();
    const updated = await op('budget_accounts_update', { id: created.json.id, budget_id: B, name: 'Fresh Card 2' });
    expect(updated.status).toBe(200);
    expect(updated.json.settled_balance).toBeUndefined();
  });
});
