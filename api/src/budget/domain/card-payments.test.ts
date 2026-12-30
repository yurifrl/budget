/**
 * Card-payment repair (domain/card-payments.ts): which group a budget's open
 * cards adopt, what applying creates, and what the rules refuse to touch
 * (ambiguous candidates, groups holding ordinary envelopes, no cards).
 *
 * DB tests are gated on Postgres reachability + migrated schema so `bun test`
 * stays green without a live DB. Fixtures are synthetic; every budget created
 * here is deleted in afterAll and cascades to groups, categories and accounts.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { Pool } from 'pg';
import { newId } from '@shared/id';

// Static imports cannot work here: ../core/db.ts throws at module load when
// DATABASE_URL is unset. Dynamic import inside try/catch keeps `bun test`
// green for DB-less environments, matching the route tests.
let pool: Pool | null = null;
let dbReady = false;

try {
  const db = await import('../../core/db');
  pool = db.pool;
  await pool.query('SELECT 1');
  const schema = await pool.query<{ t: string | null }>("select to_regclass('public.category_groups')::text as t");
  dbReady = schema.rows[0]?.t != null;
} catch {
  pool = null;
  dbReady = false;
}

const { repairCardPayments } = await import('./card-payments');

const ownerId = newId();
const budgetIds: string[] = [];

/** A fresh budget owned by the test user (nothing in it yet). */
async function makeBudget(): Promise<string> {
  const id = newId();
  budgetIds.push(id);
  await pool!.query('INSERT INTO budgets (id, name, owner_user_id) VALUES ($1, $2, $3)', [id, 'card-repair', ownerId]);
  return id;
}

async function makeGroup(budgetId: string, name: string, sortOrder = 0, flagged = false): Promise<string> {
  const id = newId();
  await pool!.query(
    `INSERT INTO category_groups (id, budget_id, name, sort_order, is_credit_card_payments, internal)
     VALUES ($1, $2, $3, $4, $5, $5)`,
    [id, budgetId, name, sortOrder, flagged],
  );
  return id;
}

async function makeCategory(budgetId: string, groupId: string, name: string, sortOrder = 0): Promise<void> {
  await pool!.query('INSERT INTO categories (budget_id, group_id, name, sort_order) VALUES ($1, $2, $3, $4)', [
    budgetId,
    groupId,
    name,
    sortOrder,
  ]);
}

async function makeAccount(budgetId: string, name: string, type = 'creditCard'): Promise<void> {
  const group = type === 'creditCard' || type === 'lineOfCredit' ? 'CREDIT' : 'CASH';
  await pool!.query(
    `INSERT INTO accounts (budget_id, name, type, account_group, on_budget) VALUES ($1, $2, $3, $4, true)`,
    [budgetId, name, type, group],
  );
}

/**
 * Live groups of the budget as [name, flagged, internal], by sort_order and name.
 * The standard group can tie with another on both, so the unflagged one comes first.
 */
async function groupsOf(budgetId: string): Promise<[string, boolean, boolean][]> {
  const rows = await pool!.query<{ name: string; ccp: boolean; internal: boolean }>(
    `SELECT name, is_credit_card_payments AS ccp, internal FROM category_groups
      WHERE budget_id = $1 AND NOT deleted ORDER BY sort_order, name, is_credit_card_payments, id`,
    [budgetId],
  );
  return rows.rows.map((r) => [r.name, r.ccp, r.internal]);
}

/** Live category names of the budget, sorted. */
async function categoriesOf(budgetId: string): Promise<string[]> {
  const rows = await pool!.query<{ name: string }>(
    'SELECT name FROM categories WHERE budget_id = $1 AND NOT deleted ORDER BY name',
    [budgetId],
  );
  return rows.rows.map((r) => r.name);
}

beforeAll(async () => {
  if (!dbReady || !pool) return;
  await (await import('../../core/migrate')).runMigrations();
  await pool.query(
    `INSERT INTO public.users (id, google_sub, email, role, status) VALUES ($1, null, $2, 'user', 'active')`,
    [ownerId, 'card-repair-test@syscd.local'],
  );
});

afterAll(async () => {
  if (!dbReady || !pool) return;
  for (const id of budgetIds) await pool.query('DELETE FROM budgets WHERE id = $1', [id]);
  await pool.query('DELETE FROM public.users WHERE id = $1', [ownerId]);
});

describe.skipIf(!dbReady)('repairCardPayments', () => {
  test('adopts the plan\'s own payments group and adds the missing card category', async () => {
    // The shape an import leaves: the group the backup called "Credit Card
    // Payments" is unflagged, and one of the two cards has no category.
    const budget = await makeBudget();
    const group = await makeGroup(budget, 'Credit Card Payments');
    await makeCategory(budget, group, 'Itau Cartao');
    await makeAccount(budget, 'Itau Cartao');
    await makeAccount(budget, 'Nubank Cartao');

    const plan = await repairCardPayments(pool!, budget, { apply: false });
    expect(plan).toMatchObject({
      cards: ['Itau Cartao', 'Nubank Cartao'],
      flagged_group: null,
      adopted_group: 'Credit Card Payments',
      candidates: ['Credit Card Payments'],
      reason: null,
      creates_group: false,
      categories_missing: ['Nubank Cartao'],
    });

    await repairCardPayments(pool!, budget, { apply: true });
    expect(await groupsOf(budget)).toEqual([['Credit Card Payments', true, true]]);
    expect(await categoriesOf(budget)).toEqual(['Itau Cartao', 'Nubank Cartao']);

    // Idempotent: a second run finds the flag, needs nothing, writes nothing.
    const again = await repairCardPayments(pool!, budget, { apply: true });
    expect(again).toMatchObject({
      flagged_group: 'Credit Card Payments',
      adopted_group: null,
      candidates: [],
      reason: 'already_flagged',
      creates_group: false,
      categories_missing: [],
    });
    expect(await groupsOf(budget)).toEqual([['Credit Card Payments', true, true]]);
    expect(await categoriesOf(budget)).toEqual(['Itau Cartao', 'Nubank Cartao']);
  });

  test('two candidate groups are ambiguous: the plan is left alone and the standard group is created', async () => {
    const budget = await makeBudget();
    const first = await makeGroup(budget, 'Card A Payments', 0);
    await makeCategory(budget, first, 'Card A');
    const second = await makeGroup(budget, 'Card B Payments', 1);
    await makeCategory(budget, second, 'Card B');
    await makeAccount(budget, 'Card A');
    await makeAccount(budget, 'Card B');

    const plan = await repairCardPayments(pool!, budget, { apply: false });
    expect(plan).toMatchObject({
      adopted_group: null,
      candidates: ['Card A Payments', 'Card B Payments'],
      reason: 'ambiguous',
      creates_group: true,
      categories_missing: ['Card A', 'Card B'],
    });

    await repairCardPayments(pool!, budget, { apply: true });
    // The standard group is inserted at sort_order 0 (as account creation writes it).
    expect(await groupsOf(budget)).toEqual([
      ['Card A Payments', false, false],
      ['Credit Card Payments', true, true],
      ['Card B Payments', false, false],
    ]);
    // Each card ends with a category both where the import put it and in the standard group.
    expect(await categoriesOf(budget)).toEqual(['Card A', 'Card A', 'Card B', 'Card B']);
  });

  test('a group holding an ordinary envelope is not adopted', async () => {
    const budget = await makeBudget();
    const group = await makeGroup(budget, 'Credit Card Payments');
    await makeCategory(budget, group, 'Mercado');
    await makeAccount(budget, 'Itau Cartao');

    const plan = await repairCardPayments(pool!, budget, { apply: false });
    expect(plan).toMatchObject({ adopted_group: null, candidates: [], reason: 'no_candidate', creates_group: true });

    await repairCardPayments(pool!, budget, { apply: true });
    expect(await groupsOf(budget)).toEqual([
      ['Credit Card Payments', false, false],
      ['Credit Card Payments', true, true],
    ]);
    expect(await categoriesOf(budget)).toEqual(['Itau Cartao', 'Mercado']);
  });

  test('an already-flagged group takes the missing category and gets no sibling', async () => {
    const budget = await makeBudget();
    const group = await makeGroup(budget, 'Credit Card Payments', 0, true);
    await makeCategory(budget, group, 'Itau Cartao');
    await makeAccount(budget, 'Itau Cartao');
    await makeAccount(budget, 'Nubank Cartao');

    await repairCardPayments(pool!, budget, { apply: true });
    expect(await groupsOf(budget)).toEqual([['Credit Card Payments', true, true]]);
    expect(await categoriesOf(budget)).toEqual(['Itau Cartao', 'Nubank Cartao']);
  });

  test('a budget with no cards is left untouched', async () => {
    const budget = await makeBudget();
    await makeGroup(budget, 'Credit Card Payments');
    await makeAccount(budget, 'Itau Conta Corrente', 'checking');

    const plan = await repairCardPayments(pool!, budget, { apply: true });
    expect(plan).toMatchObject({ cards: [], adopted_group: null, reason: 'no_candidate', creates_group: false });
    expect(await groupsOf(budget)).toEqual([['Credit Card Payments', false, false]]);
    expect(await categoriesOf(budget)).toEqual([]);
  });
});
