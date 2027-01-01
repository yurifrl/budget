/**
 * HTTP tests of the Categorize page: the queue's states/bundles/threshold,
 * accept/undo/skip and the settings. Every handler's result
 * is validated against its contract output by the test preload.
 */
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { Hono } from 'hono';

import { CATEGORIZE_HOURLY_LIMIT } from '@shared/contracts/categorize';
import { payeeAdminRowSchema } from '@shared/contracts/budget';
import budget from '../budget';

import { pool } from '../core/db';
import { configureSecretBox } from '../core/secret-box';
import { dbReady } from '../core/test-gate';
import { httpOnError } from '../core/validate';
import { JEV_MAX_OPTIONS, saveOwnKey } from '../jev';
import type { IdentityUser } from '../user';
import router from './router';
import { replaceSuggestions } from './store';
import { cleanupFixtures, newAccount, newBudget, newCategory, newGroup, newTransaction, newUser, type BudgetFixture } from './testing';
import { newId } from '@shared/id';

let acting: IdentityUser;
const app = new Hono();
app.onError(httpOnError);
app.use('*', (c, next) => {
  c.set('user', acting);
  return next();
});
app.route('/categorize', router);
app.route('/', budget);

const user = (id: string, email: string): IdentityUser => ({ id, email, googleSub: null, role: 'user', status: 'active' });
const ownerUser = () => user(a.userId, 'owner@categorize.test');
const memberUser = () => user(memberId, 'member@categorize.test');
const strangerUser = () => user(strangerId, 'stranger@categorize.test');

let a: BudgetFixture;
let memberId: string;
let strangerId: string;
let other: BudgetFixture;
const budgetIds: string[] = [];

async function call(who: IdentityUser, method: string, path: string, body?: unknown) {
  acting = who;
  return app.request(path, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}
const queue = (who: IdentityUser, extra = '') =>
  call(who, 'GET', `/categorize/queue?budget_id=${a.budgetId}&limit=50${extra}`);
const accept = (who: IdentityUser, items: unknown[], budgetId = a.budgetId) =>
  call(who, 'POST', '/categorize/accept', { budget_id: budgetId, items });
const acceptBundle = (who: IdentityUser, bundleKey: string, expectedCount: number, budgetId = a.budgetId) =>
  call(who, 'POST', '/categorize/accept', { budget_id: budgetId, bundle_key: bundleKey, expected_count: expectedCount });
const undo = (who: IdentityUser, transactionIds: string[], budgetId = a.budgetId) =>
  call(who, 'POST', '/categorize/undo', { budget_id: budgetId, transaction_ids: transactionIds });
const skip = (who: IdentityUser, transactionId: string, budgetId = a.budgetId) =>
  call(who, 'POST', '/categorize/skip', { budget_id: budgetId, transaction_id: transactionId });

async function suggest(
  transactionId: string,
  categoryId: string,
  opts: { rank?: number; confidence?: number; source?: string; status?: string; reason?: string | null } = {},
) {
  await pool.query(
    `insert into public.category_suggestions
       (transaction_id, budget_id, rank, category_id, confidence, reason, source, status)
     values ($1, $2, $3, $4, $5, $6, $7, $8)
     on conflict (transaction_id, rank) do update
       set category_id = excluded.category_id, confidence = excluded.confidence,
           reason = excluded.reason, source = excluded.source, status = excluded.status`,
    [transactionId, a.budgetId, opts.rank ?? 1, categoryId, opts.confidence ?? 0.9, opts.reason ?? 'why', opts.source ?? 'jev', opts.status ?? 'pending'],
  );
}

async function attempt(transactionId: string, outcome: 'no_suggestion' | 'failed' | 'suggested', kind: string | null = null) {
  await pool.query(
    `insert into public.categorize_attempts (transaction_id, budget_id, outcome, error_kind, attempts, input_fingerprint)
     values ($1, $2, $3, $4, 1, 'fp')`,
    [transactionId, a.budgetId, outcome, kind],
  );
}

async function queueJson(who: IdentityUser, extra = '') {
  const res = await queue(who, extra);
  expect(res.status).toBe(200);
  return res.json() as Promise<{ rows: any[]; counts: any; bundles: any[] }>;
}

async function txn(over: Parameters<typeof newTransaction>[0] extends infer T ? Partial<T> : never = {}) {
  return newTransaction({ budgetId: a.budgetId, accountId: a.accountId, date: '2026-11-20', amount: -2500, ...over });
}

beforeEach(async () => {
  if (!dbReady) return;
  await cleanupFixtures();
  a = await newBudget('page');
  memberId = await newUser('page-member');
  strangerId = await newUser('page-stranger');
  await pool.query('insert into public.budget_members (budget_id, user_id) values ($1, $2)', [a.budgetId, memberId]);
  other = await newBudget('page-other');
  budgetIds.push(a.budgetId, other.budgetId);
});

afterAll(async () => {
  if (!dbReady) return;
  await cleanupFixtures();
});

describe.skipIf(!dbReady)('queue', () => {
  test('distinguishes every state, newest first', async () => {
    const has = await txn({ payeeId: await newPayee('Bakery') });
    const below = await txn({ payeeId: await newPayee('Below') });
    const none = await txn({ payeeId: await newPayee('Nothing') });
    const failed = await txn({ payeeId: await newPayee('Broken') });
    const fresh = await txn({ payeeId: await newPayee('Fresh') });
    const dismissed = await txn({ payeeId: await newPayee('Skipped') });
    const categorized = await txn({ categoryId: a.food, payeeId: await newPayee('Done') });

    await suggest(has, a.food, { rank: 1, confidence: 0.94 });
    await suggest(has, a.dining, { rank: 2, confidence: 0.6 });
    await suggest(below, a.food, { confidence: 0.5 });
    await attempt(none, 'no_suggestion');
    await attempt(failed, 'failed', 'timeout');
    // Skipped by the person: the skip decision is what takes it out.
    await suggest(dismissed, a.food);
    expect((await skip(ownerUser(), dismissed)).status).toBe(200);
    await suggest(categorized, a.food, { confidence: 0.99 });

    const page = await queueJson(memberUser());
    const byId = new Map(page.rows.map((row) => [row.transaction_id, row]));
    expect(byId.size).toBe(5); // decided rows (dismissed/categorized) are out
    expect(byId.get(has)).toMatchObject({ state: 'has_suggestions' });
    expect(byId.get(has).suggestions).toEqual([
      { category_id: a.food, category_name: 'Food', confidence: 0.94, reason: 'why', source: 'jev' },
    ]);
    expect(byId.get(below)).toMatchObject({ state: 'below_threshold', suggestions: [] });
    expect(byId.get(none)).toMatchObject({ state: 'no_suggestion' });
    expect(byId.get(failed)).toMatchObject({ state: 'failed' });
    expect(byId.get(fresh)).toMatchObject({ state: 'not_classified' });
    expect(page.counts).toEqual({
      left_to_categorize: 5,
      above_threshold: 1,
      has_suggestions: 1,
      below_threshold: 1,
      no_suggestion: 1,
      failed: 1,
      not_classified: 1,
    });
    expect(page.bundles.map((b) => b.payee)).toEqual(['Bakery']);
  });

  test('the threshold is applied at read time', async () => {
    const t = await txn({ payeeId: await newPayee('Threshold') });
    await suggest(t, a.food, { confidence: 0.6 });
    expect((await queueJson(ownerUser())).rows[0].state).toBe('below_threshold');

    const set = await call(ownerUser(), 'PUT', '/categorize/settings', { budget_id: a.budgetId, confidence_threshold: 0.5 });
    expect(set.status).toBe(200);
    expect(await set.json()).toEqual({ budget_id: a.budgetId, confidence_threshold: 0.5 });
    const page = await queueJson(ownerUser());
    expect(page.rows[0]).toMatchObject({ state: 'has_suggestions' });
    expect(page.rows[0].suggestions[0].category_id).toBe(a.food);
    expect((await (await call(ownerUser(), 'GET', `/categorize/settings?budget_id=${a.budgetId}`)).json()).confidence_threshold).toBe(0.5);
  });

  test('bundles cover the whole queue, not the page, and split on the top suggestion', async () => {
    const payee = await newPayee('Bundle Cafe');
    const ids: string[] = [];
    for (let day = 1; day <= 3; day++) {
      const id = await txn({ payeeId: payee, date: `2026-11-0${day}`, amount: -1000 * day });
      await suggest(id, a.food, { confidence: 0.9 });
      ids.push(id);
    }
    const split = await txn({ payeeId: payee, date: '2026-11-04' });
    await suggest(split, a.dining, { confidence: 0.85 });

    const res = await call(ownerUser(), 'GET', `/categorize/queue?budget_id=${a.budgetId}&limit=1`);
    expect(res.status).toBe(200);
    const page = await res.json();
    expect(page.rows.length).toBe(1);
    expect(page.bundles.length).toBe(2);
    const bundle = page.bundles.find((b: any) => b.suggestion.category_id === a.food);
    expect(bundle).toMatchObject({ count: 3, total: -6000, first_date: '2026-11-01', last_date: '2026-11-03' });
    expect(bundle.transaction_ids).toBeUndefined();
    expect(typeof bundle.bundle_key).toBe('string');

    const bundleFilter = `bundle=${encodeURIComponent(bundle.bundle_key)}`;
    const filtered = await (await call(ownerUser(), 'GET', `/categorize/queue?budget_id=${a.budgetId}&limit=2&offset=0&${bundleFilter}`)).json();
    expect(filtered.rows.map((row: any) => row.transaction_id)).toEqual([ids[2], ids[1]]);
    const next = await (await call(ownerUser(), 'GET', `/categorize/queue?budget_id=${a.budgetId}&limit=2&offset=2&${bundleFilter}`)).json();
    expect(next.rows.map((row: any) => row.transaction_id)).toEqual([ids[0]]);
    expect(filtered.counts.left_to_categorize).toBe(4);

    const accepted = await acceptBundle(ownerUser(), bundle.bundle_key, 3);
    expect(accepted.status).toBe(200);
    expect((await accepted.json()).accepted).toBe(3);
    expect((await pool.query('select category_id from public.transactions where id = any($1)', [ids])).rows.map((r) => r.category_id))
      .toEqual([a.food, a.food, a.food]);
  });

  test('a pending suggestion on a hidden category is no_suggestion, not below_threshold', async () => {
    const hiddenOnly = await txn({ payeeId: await newPayee('Hidden only') });
    const low = await txn({ payeeId: await newPayee('Low only') });
    const hiddenAtHigh = await txn({ payeeId: await newPayee('Hidden high') });
    await suggest(hiddenOnly, a.hidden, { confidence: 0.99 });
    await suggest(low, a.food, { confidence: 0.5 });
    await suggest(hiddenAtHigh, a.hidden, { confidence: 0.99 });
    await attempt(hiddenAtHigh, 'suggested');

    const page = await queueJson(ownerUser());
    const byId = new Map(page.rows.map((row) => [row.transaction_id, row]));
    expect(byId.get(hiddenOnly)).toMatchObject({ state: 'no_suggestion', suggestions: [] });
    expect(byId.get(hiddenAtHigh)).toMatchObject({ state: 'no_suggestion', suggestions: [] });
    expect(byId.get(low)).toMatchObject({ state: 'below_threshold', suggestions: [] });
    expect(page.counts).toMatchObject({
      left_to_categorize: 3,
      above_threshold: 0,
      has_suggestions: 0,
      below_threshold: 1,
      no_suggestion: 2,
      failed: 0,
      not_classified: 0,
    });
  });

  test('a bundle above 1000 rows is refused without applying anything', async () => {
    const payee = await newPayee('Huge bundle');
    await pool.query(
      `insert into public.transactions (id, budget_id, account_id, date, amount, payee_id)
       select gen_short_id(), $1, $2, '2026-11-01', -100, $3 from generate_series(1, 1001)`,
      [a.budgetId, a.accountId, payee],
    );
    await pool.query(
      `insert into public.category_suggestions (transaction_id, budget_id, rank, category_id, confidence, source)
       select id, $2, 1, $3, 0.9, 'jev' from public.transactions where payee_id = $1 and budget_id = $2`,
      [payee, a.budgetId, a.food],
    );
    const page = await queueJson(ownerUser());
    expect(page.bundles).toHaveLength(1);
    expect(page.bundles[0]).toMatchObject({ count: 1001 });
    const res = await acceptBundle(ownerUser(), page.bundles[0].bundle_key, 1001);
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe('categorize_bundle_too_large');
    expect((await pool.query('select count(*)::int as n from public.transactions where payee_id = $1 and category_id is not null', [payee])).rows[0].n).toBe(0);
  });

  test('a bundle key that no longer resolves is 409, an invalid key is 400', async () => {
    const t = await txn({ payeeId: await newPayee('Gone bundle') });
    await suggest(t, a.food);
    const page = await queueJson(ownerUser());
    const key = page.bundles[0].bundle_key;
    await pool.query(`delete from public.category_suggestions where transaction_id = $1`, [t]);
    const gone = await acceptBundle(ownerUser(), key, 1);
    expect(gone.status).toBe(409);
    expect(await gone.json()).toMatchObject({ code: 'categorize_bundle_changed', params: { expected: 1, actual: 0 } });
    const bad = await call(ownerUser(), 'POST', '/categorize/accept', { budget_id: a.budgetId, bundle_key: 'not-a-key' });
    expect(bad.status).toBe(400);
    expect((await bad.json()).code).toBe('invalid_input');
  });

  test('bundle totals are bigint-safe above int4', async () => {
    const payee = await newPayee('Large bundle');
    const first = await txn({ payeeId: payee, date: '2026-11-01', amount: -2_000_000_000 });
    const second = await txn({ payeeId: payee, date: '2026-11-02', amount: -2_000_000_000 });
    await suggest(first, a.food);
    await suggest(second, a.food);
    const page = await queueJson(ownerUser());
    expect(page.bundles).toHaveLength(1);
    expect(page.bundles[0]).toMatchObject({ count: 2, total: -4_000_000_000 });
    const accepted = await acceptBundle(ownerUser(), page.bundles[0].bundle_key, 2);
    expect(accepted.status).toBe(200);
    expect((await accepted.json()).accepted).toBe(2);
  });

  test('a bundle key round-trips a long non-ASCII unlinked payee name', async () => {
    const name = `Loja ${'ação 🚀 '.repeat(120)}`;
    const t = await txn({ importPayeeName: name });
    await suggest(t, a.food);
    const page = await queueJson(ownerUser());
    expect(page.bundles).toHaveLength(1);
    expect(page.bundles[0]).toMatchObject({ payee: name, count: 1 });
    expect(page.bundles[0].bundle_key.length).toBeLessThan(300);

    const filtered = await (await call(
      ownerUser(),
      'GET',
      `/categorize/queue?budget_id=${a.budgetId}&bundle=${encodeURIComponent(page.bundles[0].bundle_key)}`,
    )).json();
    expect(filtered.rows.map((row: any) => row.transaction_id)).toEqual([t]);

    const accepted = await acceptBundle(ownerUser(), page.bundles[0].bundle_key, 1);
    expect(accepted.status).toBe(200);
    expect((await accepted.json()).accepted).toBe(1);
    expect((await pool.query('select category_id from public.transactions where id = $1', [t])).rows[0].category_id).toBe(a.food);
  });

  test('accept by bundle refuses a stale expected_count and applies nothing', async () => {
    const payee = await newPayee('Grew bundle');
    const first = await txn({ payeeId: payee });
    await suggest(first, a.food);
    const page = await queueJson(ownerUser());
    const bundle = page.bundles[0];
    expect(bundle).toMatchObject({ count: 1 });

    const late = await txn({ payeeId: payee });
    await suggest(late, a.food);
    const stale = await acceptBundle(ownerUser(), bundle.bundle_key, bundle.count);
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({
      code: 'categorize_bundle_changed',
      params: { expected: 1, actual: 2 },
    });
    const rows = (await pool.query('select category_id from public.transactions where id = any($1)', [[first, late]])).rows;
    expect(rows.every((row) => row.category_id === null)).toBe(true);

    // A bundle always carries the page's count; items do not take one.
    const missing = await call(ownerUser(), 'POST', '/categorize/accept', { budget_id: a.budgetId, bundle_key: bundle.bundle_key });
    expect(missing.status).toBe(400);
    expect((await missing.json()).code).toBe('invalid_input');
    const onItems = await call(ownerUser(), 'POST', '/categorize/accept', {
      budget_id: a.budgetId,
      items: [{ transaction_id: first, category_id: a.food }],
      expected_count: 1,
    });
    expect(onItems.status).toBe(400);
    expect((await onItems.json()).code).toBe('invalid_input');
  });

  test('returns the owner\'s own text and bank facts unmasked and untruncated', async () => {
    const long = `PIX ENVIADO JOAO DA SILVA CPF 123.456.789-09 ${'X'.repeat(300)}`;
    const id = await txn({
      payeeId: await newPayee('Merchant Shopper'),
      rawPayload: {
        descriptionRaw: long,
        operationType: 'PIX',
        merchant: { name: 'Padaria Central', businessName: 'Padaria Central LTDA', cnpj: '12.345.678/0001-90', category: 'Food' },
        paymentData: { receiver: { name: 'Mariana Souza' } },
      },
    });
    await suggest(id, a.food);
    const row = (await queueJson(ownerUser())).rows.find((r) => r.transaction_id === id);
    expect(row.raw_bank_description).toBe(long);
    expect(row.merchant).toEqual({
      name: 'Padaria Central',
      legal_name: 'Padaria Central LTDA',
      cnpj: '12.345.678/0001-90',
      business_category: 'Food',
      operation_type: 'PIX',
      counterparty_name: 'Mariana Souza',
    });
  });
});

async function newPayee(name: string): Promise<string> {
  const id = newId();
  await pool.query('insert into public.payees (id, budget_id, name) values ($1, $2, $3)', [id, a.budgetId, name]);
  return id;
}

describe.skipIf(!dbReady)('accept, undo and skip', () => {
  test('accepts a batch through the transaction path, marks the choice and is idempotent', async () => {
    const t1 = await txn({ payeeId: await newPayee('One') });
    const t2 = await txn({ payeeId: await newPayee('Two') });
    await suggest(t1, a.food, { rank: 1 });
    await suggest(t1, a.dining, { rank: 2 });

    const revBefore = (await pool.query('select revision from public.budgets where id = $1', [a.budgetId])).rows[0].revision;
    const res = await accept(memberUser(), [
      { transaction_id: t1, category_id: a.food },
      { transaction_id: t2, category_id: a.dining },
    ]);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ accepted: 2, items: [{ transaction_id: t1, category_id: a.food }, { transaction_id: t2, category_id: a.dining }] });

    const rows = (await pool.query('select id, category_id from public.transactions where id = any($1) order by id', [[t1, t2]])).rows;
    expect(rows.map((r) => r.category_id).sort()).toEqual([a.food, a.dining].sort());
    const suggestions = (await pool.query('select rank, status, source from public.category_suggestions where transaction_id = $1 order by rank', [t1])).rows;
    expect(suggestions).toEqual([{ rank: 1, status: 'accepted', source: 'jev' }, { rank: 2, status: 'dismissed', source: 'jev' }]);
    const revAfter = (await pool.query('select revision from public.budgets where id = $1', [a.budgetId])).rows[0].revision;
    expect(revAfter).toBeGreaterThan(revBefore);

    // Repeat: same pairs are a no-op (the decision record exists) and do not
    // bump the revision; t2's manual choice from the first accept stays.
    const repeat = await accept(memberUser(), [{ transaction_id: t1, category_id: a.food }, { transaction_id: t2, category_id: a.dining }]);
    expect(repeat.status).toBe(200);
    expect((await (await accept(memberUser(), [{ transaction_id: t2, category_id: a.dining }])).json()).accepted).toBe(0);
    expect((await pool.query('select revision from public.budgets where id = $1', [a.budgetId])).rows[0].revision).toBe(revAfter);
    const manual = (await pool.query('select source, status from public.category_suggestions where transaction_id = $1', [t2])).rows;
    expect(manual).toEqual([{ source: 'manual', status: 'accepted' }]);
    // The queue no longer shows either.
    expect((await queueJson(ownerUser())).rows).toEqual([]);
  });

  test('two concurrent accepts for one transaction: exactly one wins, the other sees it no longer needs a category', async () => {
    const t = await txn({ payeeId: await newPayee('Race') });
    await suggest(t, a.food, { rank: 1 });
    await suggest(t, a.dining, { rank: 2 });
    const [one, two] = await Promise.all([
      accept(ownerUser(), [{ transaction_id: t, category_id: a.food }]),
      accept(ownerUser(), [{ transaction_id: t, category_id: a.dining }]),
    ]);
    expect([one.status, two.status].sort()).toEqual([200, 409]);
    const loser = one.status === 409 ? one : two;
    expect((await loser.json()).code).toBe('categorize_already_categorized');
    const winnerCategory = (await pool.query('select category_id from public.transactions where id = $1', [t])).rows[0].category_id;
    expect([a.food, a.dining]).toContain(winnerCategory);
    const rows = (await pool.query('select category_id, status from public.category_suggestions where transaction_id = $1 order by rank', [t])).rows;
    expect(rows.filter((r) => r.status === 'accepted')).toEqual([{ category_id: winnerCategory, status: 'accepted' }]);
  });

  test('rejects a foreign category and a foreign transaction without applying anything', async () => {
    const t = await txn({ payeeId: await newPayee('Guard') });
    const foreignCategory = await newCategory(other.budgetId, (await newGroup(other.budgetId, 'G')), 'Foreign');

    const byCategory = await accept(ownerUser(), [{ transaction_id: t, category_id: foreignCategory }]);
    expect(byCategory.status).toBe(400);
    expect((await byCategory.json()).code).toBe('category_not_in_budget');
    expect((await pool.query('select category_id from public.transactions where id = $1', [t])).rows[0].category_id).toBeNull();

    const otherTxn = await newTransaction({ budgetId: other.budgetId, accountId: other.accountId, date: '2026-11-01', amount: -100 });
    const byTxn = await accept(ownerUser(), [{ transaction_id: otherTxn, category_id: a.food }]);
    expect(byTxn.status).toBe(404);
    expect((await pool.query('select category_id from public.transactions where id = $1', [otherTxn])).rows[0].category_id).toBeNull();

    // Partial failure: the first item is valid, the second is foreign; none is applied.
    const good = await txn({ payeeId: await newPayee('Good') });
    const partial = await accept(ownerUser(), [{ transaction_id: good, category_id: a.food }, { transaction_id: otherTxn, category_id: a.food }]);
    expect(partial.status).toBe(404);
    expect((await pool.query('select category_id from public.transactions where id = $1', [good])).rows[0].category_id).toBeNull();
  });

  test('rejects a category that is not assignable, an already categorized row and one that no longer needs a category', async () => {
    const hidden = await txn({ payeeId: await newPayee('Hidden Cat') });
    const hiddenRes = await accept(ownerUser(), [{ transaction_id: hidden, category_id: a.hidden }]);
    expect(hiddenRes.status).toBe(400);
    expect((await hiddenRes.json()).code).toBe('category_not_assignable');

    const done = await txn({ categoryId: a.food, payeeId: await newPayee('Already') });
    const doneRes = await accept(ownerUser(), [{ transaction_id: done, category_id: a.dining }]);
    expect(doneRes.status).toBe(409);
    expect((await doneRes.json()).code).toBe('categorize_already_categorized');

    const inflow = await txn({ amount: 50_000, payeeId: await newPayee('Salary') });
    const inflowRes = await accept(ownerUser(), [{ transaction_id: inflow, category_id: a.food }]);
    expect(inflowRes.status).toBe(409);
    expect((await inflowRes.json()).code).toBe('categorize_not_needing_category');
  });

  test('undo clears the category and restores suggestions; a changed category is stale', async () => {
    const t = await txn({ payeeId: await newPayee('Undo') });
    await suggest(t, a.food, { rank: 1 });
    await suggest(t, a.dining, { rank: 2 });
    const accepted = await (await accept(ownerUser(), [{ transaction_id: t, category_id: a.food }])).json();

    const back = await undo(ownerUser(), [t]);
    expect(back.status).toBe(200);
    expect(await back.json()).toEqual({ restored: 1, transaction_ids: [t], skipped: [] });
    expect((await pool.query('select category_id from public.transactions where id = $1', [t])).rows[0].category_id).toBeNull();
    expect((await pool.query('select rank, status from public.category_suggestions where transaction_id = $1 order by rank', [t])).rows)
      .toEqual([{ rank: 1, status: 'pending' }, { rank: 2, status: 'pending' }]);
    // The decision was consumed: a second undo has nothing to reverse.
    expect(await (await undo(ownerUser(), [t])).json())
      .toEqual({ restored: 0, transaction_ids: [], skipped: [{ transaction_id: t, reason: 'no_decision' }] });

    // Accept again, then change the category behind the page's back: undo
    // leaves it alone and reports it skipped.
    await accept(ownerUser(), [{ transaction_id: t, category_id: a.food }]);
    await pool.query('update public.transactions set category_id = $2 where id = $1', [t, a.dining]);
    const stale = await undo(ownerUser(), [t]);
    expect(stale.status).toBe(200);
    expect(await stale.json()).toEqual({ restored: 0, transaction_ids: [], skipped: [{ transaction_id: t, reason: 'category_changed' }] });
    expect((await pool.query('select category_id from public.transactions where id = $1', [t])).rows[0].category_id).toBe(a.dining);
    expect((await pool.query('select status from public.category_suggestions where transaction_id = $1 order by rank', [t])).rows.map((r) => r.status))
      .toEqual(['accepted', 'dismissed']);
  });

  test('undo applies eligible items and skips a changed one in the same batch', async () => {
    const changed = await txn({ payeeId: await newPayee('Changed') });
    const eligible = await txn({ payeeId: await newPayee('Eligible') });
    await accept(ownerUser(), [
      { transaction_id: changed, category_id: a.food },
      { transaction_id: eligible, category_id: a.dining },
    ]);
    await pool.query('update public.transactions set category_id = $2 where id = $1', [changed, a.dining]);
    const res = await undo(ownerUser(), [changed, eligible]);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ restored: 1, transaction_ids: [eligible], skipped: [{ transaction_id: changed, reason: 'category_changed' }] });
    const after = (await pool.query('select id, category_id from public.transactions where id = any($1)', [[changed, eligible]])).rows;
    expect(Object.fromEntries(after.map((r) => [r.id, r.category_id]))).toEqual({ [changed]: a.dining, [eligible]: null });
  });

  test('accept refuses a skipped transaction (the decision freezes it)', async () => {
    const t = await txn({ payeeId: await newPayee('Frozen') });
    await suggest(t, a.food);
    await skip(ownerUser(), t);
    const res = await accept(ownerUser(), [{ transaction_id: t, category_id: a.food }]);
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe('categorize_already_categorized');
    expect((await pool.query('select category_id from public.transactions where id = $1', [t])).rows[0].category_id).toBeNull();
  });


  test('repeat accept keeps the suggestion and undo restores it to pending (no manual overwrite)', async () => {
    const t = await txn({ payeeId: await newPayee('Repeat model') });
    await suggest(t, a.food, { rank: 1, source: 'jev' });
    expect((await (await accept(ownerUser(), [{ transaction_id: t, category_id: a.food }])).json()).accepted).toBe(1);
    const repeat = await accept(ownerUser(), [{ transaction_id: t, category_id: a.food }]);
    expect(repeat.status).toBe(200);
    expect((await repeat.json()).accepted).toBe(0);
    expect((await pool.query('select rank, status, source from public.category_suggestions where transaction_id = $1', [t])).rows)
      .toEqual([{ rank: 1, status: 'accepted', source: 'jev' }]);
    const back = await undo(ownerUser(), [t]);
    expect(await back.json()).toEqual({ restored: 1, transaction_ids: [t], skipped: [] });
    expect((await pool.query('select rank, status, source from public.category_suggestions where transaction_id = $1', [t])).rows)
      .toEqual([{ rank: 1, status: 'pending', source: 'jev' }]);
  });

  test('an accepted row whose category was cleared by hand is back in the queue, counted and accepted again', async () => {
    const payee = await newPayee('Cleared');
    const t = await txn({ payeeId: payee });
    await suggest(t, a.food, { rank: 1, confidence: 0.9 });
    await suggest(t, a.dining, { rank: 2, confidence: 0.85 });
    expect((await (await accept(ownerUser(), [{ transaction_id: t, category_id: a.food }])).json()).accepted).toBe(1);

    // The register clears the category by hand; nothing on the shared
    // transactions table touches the decision, so it went stale.
    await pool.query('update public.transactions set category_id = null where id = $1', [t]);

    const page = await queueJson(ownerUser());
    expect(page.rows.map((row) => row.transaction_id)).toEqual([t]);
    expect(page.rows[0]).toMatchObject({ state: 'has_suggestions' });
    expect(page.rows[0].suggestions.map((s: { category_id: string }) => s.category_id)).toEqual([a.food, a.dining]);
    expect(page.counts).toMatchObject({ left_to_categorize: 1, above_threshold: 1, has_suggestions: 1 });
    expect(page.bundles).toHaveLength(1);
    expect(page.bundles[0]).toMatchObject({ payee: 'Cleared', count: 1, suggestion: { category_id: a.food } });

    // Undo is unchanged: a category cleared by hand is not accept's to revert,
    // and it must leave the stale record alone.
    expect(await (await undo(ownerUser(), [t])).json())
      .toEqual({ restored: 0, transaction_ids: [], skipped: [{ transaction_id: t, reason: 'category_changed' }] });
    expect((await pool.query('select count(*)::int as n from public.categorize_decisions where transaction_id = $1', [t])).rows[0].n).toBe(1);

    // The bundle still resolves the revived row; accepting it replaces the
    // stale record (the user changes) instead of no-op'ing or refusing.
    expect((await (await acceptBundle(memberUser(), page.bundles[0].bundle_key, 1)).json()).accepted).toBe(1);
    expect((await pool.query('select category_id from public.transactions where id = $1', [t])).rows[0].category_id).toBe(a.food);
    expect((await pool.query('select kind, category_id, user_id from public.categorize_decisions where transaction_id = $1', [t])).rows)
      .toEqual([{ kind: 'accept', category_id: a.food, user_id: memberId }]);
    expect((await pool.query('select status from public.category_suggestions where transaction_id = $1 order by rank', [t])).rows.map((r) => r.status))
      .toEqual(['accepted', 'dismissed']);
    expect((await queueJson(ownerUser())).rows).toEqual([]);

    // Cleared again and accepted with a DIFFERENT category: a stale accept
    // takes another pair too.
    await pool.query('update public.transactions set category_id = null where id = $1', [t]);
    expect((await (await accept(ownerUser(), [{ transaction_id: t, category_id: a.dining }])).json()).accepted).toBe(1);
    expect((await pool.query('select category_id from public.transactions where id = $1', [t])).rows[0].category_id).toBe(a.dining);
    expect((await pool.query('select kind, category_id from public.categorize_decisions where transaction_id = $1', [t])).rows)
      .toEqual([{ kind: 'accept', category_id: a.dining }]);
  });

  test('a stale accept is a candidate again, the engine write replaces its suggestions, and skip then freezes it', async () => {
    const t = await txn({ payeeId: await newPayee('Reclassified') });
    await suggest(t, a.food, { rank: 1, confidence: 0.9 });
    await suggest(t, a.dining, { rank: 2, confidence: 0.85 });
    await accept(ownerUser(), [{ transaction_id: t, category_id: a.food }]);
    await pool.query('update public.transactions set category_id = null where id = $1', [t]);

    // The run's write is not blocked by the accepted/dismissed rows: they are
    // restored to pending and the fresh answer replaces them.
    expect(
      await replaceSuggestions(pool, a.budgetId, t, [
        { target: { kind: 'category', categoryId: a.dining }, confidence: 0.95, reason: 'fresh', source: 'jev', provider: null, model: null },
      ]),
    ).toBe(1);
    const page = await queueJson(ownerUser());
    expect(page.rows[0].suggestions).toEqual([
      { category_id: a.dining, category_name: 'Dining', confidence: 0.95, reason: 'fresh', source: 'jev' },
    ]);

    const skipped = await skip(ownerUser(), t);
    expect(await skipped.json()).toEqual({ dismissed: 1 });
    expect((await pool.query('select kind, category_id from public.categorize_decisions where transaction_id = $1', [t])).rows)
      .toEqual([{ kind: 'skip', category_id: null }]);
    expect((await queueJson(ownerUser())).rows).toEqual([]);
    expect(
      await replaceSuggestions(pool, a.budgetId, t, [
        { target: { kind: 'category', categoryId: a.food }, confidence: 0.9, reason: 'late', source: 'jev', provider: null, model: null },
      ]),
    ).toBeNull();
  });

  test('an accepted row whose category was changed by hand stays out of the queue and undo reports category_changed', async () => {
    const t = await txn({ payeeId: await newPayee('Hand changed') });
    await suggest(t, a.food);
    await accept(ownerUser(), [{ transaction_id: t, category_id: a.food }]);
    await pool.query('update public.transactions set category_id = $2 where id = $1', [t, a.dining]);

    expect((await queueJson(ownerUser())).rows).toEqual([]);
    const back = await undo(ownerUser(), [t]);
    expect(await back.json()).toEqual({ restored: 0, transaction_ids: [], skipped: [{ transaction_id: t, reason: 'category_changed' }] });
    expect((await pool.query('select category_id from public.transactions where id = $1', [t])).rows[0].category_id).toBe(a.dining);
  });

  test('P1: undo does not clear a category a person set by hand', async () => {
    const t = await txn({ categoryId: a.food, payeeId: await newPayee('Hand set') });
    const res = await undo(ownerUser(), [t]);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ restored: 0, transaction_ids: [], skipped: [{ transaction_id: t, reason: 'no_decision' }] });
    expect((await pool.query('select category_id from public.transactions where id = $1', [t])).rows[0].category_id).toBe(a.food);
    expect((await pool.query('select count(*)::int as n from public.categorize_decisions where transaction_id = $1', [t])).rows[0].n).toBe(0);
  });

  test('P2: undo leaves an uncategorized inflow, and its account balance, alone', async () => {
    const t = await txn({ amount: 50_000, payeeId: await newPayee('Inflow') });
    const before = (await pool.query('select cleared_balance, uncleared_balance from public.accounts where id = $1', [a.accountId])).rows[0];
    const res = await undo(ownerUser(), [t]);
    expect(await res.json()).toEqual({ restored: 0, transaction_ids: [], skipped: [{ transaction_id: t, reason: 'no_decision' }] });
    expect((await pool.query('select category_id from public.transactions where id = $1', [t])).rows[0].category_id).toBeNull();
    expect((await pool.query('select cleared_balance, uncleared_balance from public.accounts where id = $1', [a.accountId])).rows[0]).toEqual(before);
  });

  test('P3: undo does not detach an upcoming repeat occurrence, even with a record', async () => {
    const t = await txn({ categoryId: a.food, upcoming: true, payeeId: await newPayee('Scheduled') });
    const plain = await undo(ownerUser(), [t]);
    expect(await plain.json()).toEqual({ restored: 0, transaction_ids: [], skipped: [{ transaction_id: t, reason: 'no_decision' }] });
    expect((await pool.query('select category_id, upcoming from public.transactions where id = $1', [t])).rows[0])
      .toEqual({ category_id: a.food, upcoming: true });

    await pool.query(
      `insert into public.categorize_decisions (transaction_id, budget_id, category_id, user_id) values ($1, $2, $3, $4)`,
      [t, a.budgetId, a.food, a.userId],
    );
    const guarded = await undo(ownerUser(), [t]);
    expect(await guarded.json()).toEqual({ restored: 0, transaction_ids: [], skipped: [{ transaction_id: t, reason: 'upcoming' }] });
    expect((await pool.query('select category_id, upcoming from public.transactions where id = $1', [t])).rows[0])
      .toEqual({ category_id: a.food, upcoming: true });
  });

  test('P4: undo does not reopen a skipped transaction', async () => {
    const t = await txn({ payeeId: await newPayee('Skipped undo') });
    await suggest(t, a.food);
    await skip(ownerUser(), t);
    const res = await undo(ownerUser(), [t]);
    expect(await res.json()).toEqual({ restored: 0, transaction_ids: [], skipped: [{ transaction_id: t, reason: 'skipped' }] });
    expect((await pool.query('select status from public.category_suggestions where transaction_id = $1', [t])).rows)
      .toEqual([{ status: 'dismissed' }]);
    expect((await queueJson(ownerUser())).rows).toEqual([]);
  });

  test('P7: accept refuses a hand-categorized row instead of recording a manual choice', async () => {
    const t = await txn({ amount: 50_000, categoryId: a.food, payeeId: await newPayee('Hand inflow') });
    const res = await accept(ownerUser(), [{ transaction_id: t, category_id: a.food }]);
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe('categorize_already_categorized');
    expect((await pool.query('select category_id from public.transactions where id = $1', [t])).rows[0].category_id).toBe(a.food);
    expect((await pool.query('select count(*)::int as n from public.category_suggestions where transaction_id = $1', [t])).rows[0].n).toBe(0);
    expect((await pool.query('select count(*)::int as n from public.categorize_decisions where transaction_id = $1', [t])).rows[0].n).toBe(0);
  });

  test('skip dismisses every suggestion, removes the row from the queue and is idempotent', async () => {
    const t = await txn({ payeeId: await newPayee('Skip') });
    await suggest(t, a.food, { rank: 1 });
    await suggest(t, a.dining, { rank: 2 });
    const res = await skip(memberUser(), t);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ dismissed: 2 });
    expect((await queueJson(ownerUser())).rows).toEqual([]);
    expect(await (await skip(memberUser(), t)).json()).toEqual({ dismissed: 0 });
  });

  test('skip works for any queued state, records a skip and bumps the revision once', async () => {
    const none = await txn({ payeeId: await newPayee('Skip none') });
    await attempt(none, 'no_suggestion');
    const failed = await txn({ payeeId: await newPayee('Skip failed') });
    await attempt(failed, 'failed', 'timeout');
    const fresh = await txn({ payeeId: await newPayee('Skip fresh') });
    expect((await queueJson(ownerUser())).counts.left_to_categorize).toBe(3);

    const revBefore = (await pool.query('select revision from public.budgets where id = $1', [a.budgetId])).rows[0].revision;
    for (const id of [none, failed, fresh]) {
      const res = await skip(ownerUser(), id);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ dismissed: 0 });
    }
    const revAfter = (await pool.query('select revision from public.budgets where id = $1', [a.budgetId])).rows[0].revision;
    expect(revAfter).toBeGreaterThan(revBefore);
    expect((await queueJson(ownerUser())).rows).toEqual([]);
    const decisions = (await pool.query('select transaction_id, kind, category_id from public.categorize_decisions where budget_id = $1 order by transaction_id', [a.budgetId])).rows;
    expect(decisions.map((row) => row.kind)).toEqual(['skip', 'skip', 'skip']);
    expect(decisions.every((row) => row.category_id === null)).toBe(true);

    // Repeat changes nothing, so it does not bump again.
    expect(await (await skip(ownerUser(), none)).json()).toEqual({ dismissed: 0 });
    expect((await pool.query('select revision from public.budgets where id = $1', [a.budgetId])).rows[0].revision).toBe(revAfter);

    // Undo never touches a skip record.
    const undoSkip = await undo(ownerUser(), [none]);
    expect(await undoSkip.json()).toEqual({ restored: 0, transaction_ids: [], skipped: [{ transaction_id: none, reason: 'skipped' }] });
    expect((await pool.query('select kind from public.categorize_decisions where transaction_id = $1', [none])).rows[0].kind).toBe('skip');
    expect((await queueJson(ownerUser())).rows).toEqual([]);
  });

  test('a skipped row is frozen for the engine: not a candidate and no suggestion write', async () => {
    const t = await txn({ payeeId: await newPayee('Frozen') });
    await skip(ownerUser(), t);
    expect(
      await replaceSuggestions(pool, a.budgetId, t, [
        { target: { kind: 'category', categoryId: a.food }, confidence: 0.9, reason: 'late', source: 'jev', provider: null, model: null },
      ]),
    ).toBeNull();
    expect((await pool.query('select count(*)::int as n from public.category_suggestions where transaction_id = $1', [t])).rows[0].n).toBe(0);
  });

  test('a job suggestion write does not bump the revision; skip, accept and undo do', async () => {
    const revision = async () =>
      (await pool.query('select revision from public.budgets where id = $1', [a.budgetId])).rows[0].revision as number;

    const skipped = await txn({ payeeId: await newPayee('Revision skip') });
    const rev0 = await revision();
    await suggest(skipped, a.food);
    expect(await revision()).toBe(rev0);
    await skip(ownerUser(), skipped);
    const rev1 = await revision();
    expect(rev1).toBeGreaterThan(rev0);

    const accepted = await txn({ payeeId: await newPayee('Revision accept') });
    await accept(ownerUser(), [{ transaction_id: accepted, category_id: a.food }]);
    const rev2 = await revision();
    expect(rev2).toBeGreaterThan(rev1);

    expect((await undo(ownerUser(), [accepted])).status).toBe(200);
    expect(await revision()).toBeGreaterThan(rev2);
  });

  test('undo leaves a row that became an inflow or a transfer after accept', async () => {
    const savings = await newAccount(a.budgetId, 'Savings');
    const inflow = await txn({ payeeId: await newPayee('Became inflow') });
    await suggest(inflow, a.food);
    await accept(ownerUser(), [{ transaction_id: inflow, category_id: a.food }]);
    await pool.query('update public.transactions set amount = 5000 where id = $1', [inflow]);

    const transfer = await txn({ payeeId: await newPayee('Became transfer') });
    await suggest(transfer, a.food);
    await accept(ownerUser(), [{ transaction_id: transfer, category_id: a.food }]);
    await pool.query('update public.transactions set transfer_account_id = $2 where id = $1', [transfer, savings]);

    const res = await undo(ownerUser(), [inflow, transfer]);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      restored: 0,
      transaction_ids: [],
      skipped: [
        { transaction_id: inflow, reason: 'category_changed' },
        { transaction_id: transfer, reason: 'category_changed' },
      ],
    });
    const rows = (await pool.query('select category_id from public.transactions where id = any($1) order by id', [[inflow, transfer]])).rows;
    expect(rows.map((row) => row.category_id)).toEqual([a.food, a.food]);
  });

  test('duplicate transaction ids in one batch are invalid input', async () => {
    const t = await txn({ payeeId: await newPayee('Dupes') });
    const dupAccept = await accept(ownerUser(), [{ transaction_id: t, category_id: a.food }, { transaction_id: t, category_id: a.food }]);
    expect(dupAccept.status).toBe(400);
    expect((await dupAccept.json()).code).toBe('invalid_input');
    const dupUndo = await undo(ownerUser(), [t, t]);
    expect(dupUndo.status).toBe(400);
    expect((await dupUndo.json()).code).toBe('invalid_input');
  });

  test('overlapping accepts in opposite order do not deadlock (ids locked in order)', async () => {
    const t1 = await txn({ payeeId: await newPayee('Order one') });
    const t2 = await txn({ payeeId: await newPayee('Order two') });
    const [one, two] = await Promise.all([
      accept(ownerUser(), [{ transaction_id: t1, category_id: a.food }, { transaction_id: t2, category_id: a.dining }]),
      accept(ownerUser(), [{ transaction_id: t2, category_id: a.dining }, { transaction_id: t1, category_id: a.food }]),
    ]);
    expect([one.status, two.status]).toEqual([200, 200]);
    const rows = (await pool.query('select id, category_id from public.transactions where id = any($1)', [[t1, t2]])).rows;
    expect(Object.fromEntries(rows.map((r) => [r.id, r.category_id]))).toEqual({ [t1]: a.food, [t2]: a.dining });
  });

  test('accept and undo with overlapping ids in opposite order do not deadlock', async () => {
    const t1 = await txn({ payeeId: await newPayee('Mixed one') });
    const t2 = await txn({ payeeId: await newPayee('Mixed two') });
    await accept(ownerUser(), [{ transaction_id: t1, category_id: a.food }, { transaction_id: t2, category_id: a.dining }]);
    const [back, again] = await Promise.all([
      undo(ownerUser(), [t2, t1]),
      accept(ownerUser(), [{ transaction_id: t2, category_id: a.dining }, { transaction_id: t1, category_id: a.food }]),
    ]);
    expect([back.status, again.status]).toEqual([200, 200]);
  });

  test('undo bumps the budget revision', async () => {
    const t = await txn({ payeeId: await newPayee('Undo revision') });
    await suggest(t, a.food);
    await accept(ownerUser(), [{ transaction_id: t, category_id: a.food }]);
    const revBefore = (await pool.query('select revision from public.budgets where id = $1', [a.budgetId])).rows[0].revision;
    expect((await undo(ownerUser(), [t])).status).toBe(200);
    const revAfter = (await pool.query('select revision from public.budgets where id = $1', [a.budgetId])).rows[0].revision;
    expect(revAfter).toBeGreaterThan(revBefore);
  });
});

describe.skipIf(!dbReady)('access', () => {
  test('a non-member gets 404 on every operation and nothing changes', async () => {
    const t = await txn({ payeeId: await newPayee('Private') });
    await suggest(t, a.food);
    const requests: [string, string, unknown?][] = [
      ['GET', `/categorize/queue?budget_id=${a.budgetId}`],
      ['POST', '/categorize/accept', { budget_id: a.budgetId, items: [{ transaction_id: t, category_id: a.food }] }],
      ['POST', '/categorize/undo', { budget_id: a.budgetId, items: [{ transaction_id: t, category_id: a.food }] }],
      ['POST', '/categorize/skip', { budget_id: a.budgetId, transaction_id: t }],
      ['GET', `/categorize/settings?budget_id=${a.budgetId}`],
      ['PUT', '/categorize/settings', { budget_id: a.budgetId, confidence_threshold: 0.1 }],
    ];
    for (const [method, path, body] of requests) {
      const res = await call(strangerUser(), method, path, body);
      expect(res.status, `${method} ${path}`).toBe(404);
      expect((await res.text()).includes('Private')).toBe(false);
    }
    expect((await pool.query('select category_id from public.transactions where id = $1', [t])).rows[0].category_id).toBeNull();
    expect((await pool.query('select 1 from public.categorize_settings where budget_id = $1', [a.budgetId])).rowCount).toBe(0);
  });

  test('a member who is not the owner reads the page', async () => {
    const t = await txn({ payeeId: await newPayee('Member Read') });
    await suggest(t, a.food);
    const page = await queueJson(memberUser());
    expect(page.rows.length).toBe(1);

    // The member cannot see a foreign budget either.
    const foreign = await call(memberUser(), 'GET', `/categorize/queue?budget_id=${other.budgetId}`);
    expect(foreign.status).toBe(404);
  });
});

/**
 * The API's error body, read field by field: a test asserting on a refusal is
 * the boundary here, so its shape is checked rather than assumed.
 */
async function refusal(res: Response): Promise<{ error: string; code: string; reason: unknown; max: unknown; minutes: unknown }> {
  const raw: unknown = await res.json();
  if (typeof raw !== 'object' || raw === null) throw new Error('the response body is not an object');
  if (!('error' in raw) || typeof raw.error !== 'string') throw new Error('the error body has no message');
  if (!('code' in raw) || typeof raw.code !== 'string') throw new Error('the error body has no code');
  const params = 'params' in raw ? raw.params : undefined;
  const param = (key: 'reason' | 'max' | 'minutes'): unknown => {
    if (typeof params !== 'object' || params === null) return undefined;
    return key in params ? (params as Record<string, unknown>)[key] : undefined;
  };
  return { error: raw.error, code: raw.code, reason: param('reason'), max: param('max'), minutes: param('minutes') };
}

describe.skipIf(!dbReady)('starting a run', () => {
  const start = (who: IdentityUser, budgetId = a.budgetId) => call(who, 'POST', '/categorize/run', { budget_id: budgetId });
  const queued = async () =>
    (
      await pool.query("select 1 from jobs.job_runs where job_type = 'categorize_run' and subject_key = $1", [
        a.budgetId,
      ])
    ).rowCount;

  test('a run that cannot be answered is refused before a job exists, with its own reason', async () => {
    // No key: the sentence names why (no shared key for this account), never the
    // generic "Jev is not available", and the page can read the reason back.
    const noKey = await start(ownerUser());
    expect(noKey.status).toBe(503);
    const rejected = await refusal(noKey);
    expect(rejected.code).toBe('jev_unavailable');
    expect(rejected.reason).toBe('flag_off');
    expect(rejected.error).toContain('shared key');
    expect(await queued()).toBe(0);

    configureSecretBox({ current: 1, keys: new Map([[1, new Uint8Array(32).fill(7)]]) });
    try {
      await saveOwnKey(pool, a.userId, 'sk-or-v1-0123456789abcdef');

      // A key but nothing Jev may suggest from: its own code, still no job.
      await pool.query('update public.categories set hidden = true where budget_id = $1', [a.budgetId]);
      const none = await start(ownerUser());
      expect(none.status).toBe(409);
      expect((await refusal(none)).code).toBe('categorize_no_categories');
      expect(await queued()).toBe(0);

      // More categories than one call may offer: its own code and the limit.
      await pool.query('update public.categories set hidden = false where budget_id = $1', [a.budgetId]);
      const groupId = await newGroup(a.budgetId, 'Bulk');
      await pool.query(
        `insert into public.categories (id, budget_id, group_id, name)
         select gen_short_id(), $1, $2, 'Bulk ' || n from generate_series(1, $3::int) n`,
        [a.budgetId, groupId, JEV_MAX_OPTIONS + 1],
      );
      const tooMany = await start(ownerUser());
      expect(tooMany.status).toBe(409);
      const capped = await refusal(tooMany);
      expect(capped.code).toBe('categorize_too_many_categories');
      expect(capped.max).toBe(JEV_MAX_OPTIONS);
      expect(await queued()).toBe(0);
    } finally {
      configureSecretBox(null);
    }
  });
});

/**
 * The run's size: what the person chose, trimmed by the rolling hour's safety
 * allowance. Each case gets its own budget so a run in flight from a previous
 * case cannot answer for it.
 */
describe.skipIf(!dbReady)('the size of a run', () => {
  const start = (body: Record<string, unknown>) => call(ownerUser(), 'POST', '/categorize/run', body);

  /** The take the queued run carries, as the worker will receive it. */
  async function takeOf(budgetId: string): Promise<number | null> {
    const { rows } = await pool.query<{ take: number | null }>(
      `select (input->>'take')::int as take from jobs.job_runs
        where job_type = 'categorize_run' and subject_key = $1
        order by created_at desc limit 1`,
      [budgetId],
    );
    return rows[0]?.take ?? null;
  }

  async function jobsOf(budgetId: string): Promise<number> {
    const { rowCount } = await pool.query("select 1 from jobs.job_runs where job_type = 'categorize_run' and subject_key = $1", [
      budgetId,
    ]);
    return rowCount ?? 0;
  }

  /**
   * `count` transactions with one counted call each, aged `minutesAgo` (the
   * per-row call counter the hour's allowance is derived from). They stay waiting rows themselves (a
   * fingerprint that matches nothing), so the queue is never empty by accident.
   */
  async function seedSent(b: BudgetFixture, count: number, minutesAgo: number): Promise<void> {
    await pool.query(
      `with made as (
         insert into public.transactions (id, budget_id, account_id, date, amount)
         select gen_short_id(), $1, $2, date '2026-10-01', -1 from generate_series(1, $3::int)
         returning id
       )
       insert into public.categorize_attempts
         (transaction_id, budget_id, outcome, model, input_fingerprint, last_attempt_at, hour_calls, hour_started_at)
       select id, $1, 'suggested', 'typesafe/jev', 'allowance-probe', now() - make_interval(mins => $4::int),
              1, now() - make_interval(mins => $4::int) from made`,
      [b.budgetId, b.accountId, count, minutesAgo],
    );
  }

  async function waiting(b: BudgetFixture, count: number): Promise<void> {
    for (let i = 0; i < count; i++) {
      await newTransaction({ budgetId: b.budgetId, accountId: b.accountId, date: '2026-11-21', amount: -100 - i });
    }
  }

  beforeEach(async () => {
    configureSecretBox({ current: 1, keys: new Map([[1, new Uint8Array(32).fill(7)]]) });
    await saveOwnKey(pool, a.userId, 'sk-or-v1-0123456789abcdef');
  });

  afterAll(() => {
    configureSecretBox(null);
  });

  test('a run takes the number the person chose', async () => {
    await waiting(a, 5);
    const res = await start({ budget_id: a.budgetId, count: 3 });
    expect(res.status).toBe(200);
    const status = (await res.json()) as { candidates: number; waiting: number };
    expect(status.waiting).toBe(5);
    expect(status.candidates).toBe(5);
    expect(await takeOf(a.budgetId)).toBe(3);
  });

  test('with no count asked for, a run takes everything waiting', async () => {
    await waiting(a, 4);
    const res = await start({ budget_id: a.budgetId });
    expect(res.status).toBe(200);
    expect(await takeOf(a.budgetId)).toBe(4);
  });

  test('the hour trims a start to what is left of its allowance', async () => {
    await seedSent(a, CATEGORIZE_HOURLY_LIMIT - 2, 0);
    await waiting(a, 3);
    const res = await start({ budget_id: a.budgetId, count: 100 });
    expect(res.status).toBe(200);
    const status = (await res.json()) as {
      candidates: number;
      hourly: { limit: number; used: number; frees_in_minutes: number | null };
    };
    expect(status.hourly.limit).toBe(CATEGORIZE_HOURLY_LIMIT);
    expect(status.hourly.used).toBe(CATEGORIZE_HOURLY_LIMIT - 2);
    expect(status.hourly.frees_in_minutes).toBeGreaterThan(0);
    expect(status.hourly.frees_in_minutes).toBeLessThanOrEqual(60);
    // What is left of the hour, not the 100 asked for.
    expect(status.candidates).toBe(2);
    expect(await takeOf(a.budgetId)).toBe(2);
  });

  test('with nothing left in the hour, a start is refused naming when it frees', async () => {
    await seedSent(a, CATEGORIZE_HOURLY_LIMIT, 30);
    await waiting(a, 2);
    const res = await start({ budget_id: a.budgetId });
    expect(res.status).toBe(429);
    const denied = await refusal(res);
    expect(denied.code).toBe('categorize_hourly_limit');
    expect(denied.minutes).toBeGreaterThan(0);
    expect(denied.minutes).toBeLessThanOrEqual(30);
    expect(denied.error).toContain('hour');
    expect(await jobsOf(a.budgetId)).toBe(0);
  });

  test('starting again while a run is in flight answers that same run, even with the hour spent', async () => {
    await waiting(a, 2);
    const first = await start({ budget_id: a.budgetId, count: 2 });
    expect(first.status).toBe(200);
    const firstStatus = (await first.json()) as { run: { run_id: string } | null };

    await seedSent(a, CATEGORIZE_HOURLY_LIMIT, 0);
    const again = await start({ budget_id: a.budgetId, count: 2 });
    expect(again.status).toBe(200);
    const againStatus = (await again.json()) as { run: { run_id: string } | null };
    expect(againStatus.run?.run_id).toBe(firstStatus.run?.run_id);
    expect(await jobsOf(a.budgetId)).toBe(1);
  });
});

/**
 * Jev's transfer answers and what the page does with them: the read that feeds
 * the Transfers section, and accept/undo through the same transaction PATCH path
 * the register uses (payee becomes the account's system payee, the category is
 * cleared, the other leg is paired).
 */
describe.skipIf(!dbReady)('transfers Jev suggested', () => {
  const transfers = (who: IdentityUser, budgetId = a.budgetId) =>
    call(who, 'GET', `/categorize/transfers?budget_id=${budgetId}`);

  /** A pending suggestion that names an account instead of a category. */
  async function suggestTransfer(transactionId: string, accountId: string, confidence = 0.9): Promise<void> {
    await pool.query(
      `insert into public.category_suggestions
         (transaction_id, budget_id, rank, transfer_account_id, confidence, reason, source, status)
       values ($1, $2, 1, $3, $4, null, 'jev', 'pending')
       on conflict (transaction_id, rank) do update
         set category_id = null, transfer_account_id = excluded.transfer_account_id,
             confidence = excluded.confidence, status = 'pending'`,
      [transactionId, a.budgetId, accountId, confidence],
    );
  }

  async function rowOf(id: string): Promise<{
    category_id: string | null;
    payee_id: string | null;
    transfer_account_id: string | null;
    transfer_transaction_id: string | null;
  }> {
    const { rows } = await pool.query<{
      category_id: string | null;
      payee_id: string | null;
      transfer_account_id: string | null;
      transfer_transaction_id: string | null;
    }>('select category_id, payee_id, transfer_account_id, transfer_transaction_id from public.transactions where id = $1', [id]);
    return rows[0]!;
  }

  /** The account's system transfer payee. The read creates it on first use. */
  async function transferPayeeOf(accountId: string): Promise<string | null> {
    const { rows } = await pool.query<{ transfer_payee_id: string | null }>(
      'select transfer_payee_id from public.accounts where id = $1',
      [accountId],
    );
    return rows[0]?.transfer_payee_id ?? null;
  }

  test('the read groups pending suggestions by the account they name and by direction', async () => {
    const savings = await newAccount(a.budgetId, 'Savings');
    const closed = await newAccount(a.budgetId, 'Closed', { closed: true });
    // A pair: the outflow sits here and the inflow in Savings, so each row's
    // answer names the OTHER account (the one the money moved to / came from).
    // Four days apart: still one pair for Jev (a week's window), but beyond the
    // matcher's three-day rule, whose suspects it lists itself instead.
    const out = await txn({ amount: -4200 });
    const into = await txn({ accountId: savings, amount: 4200, date: '2026-11-16' });
    await suggestTransfer(out, savings);
    await suggestTransfer(into, a.accountId);
    // Never shown: below the budget threshold, naming a closed account, on a row
    // that already has a category, and on a row the person already refused.
    await suggestTransfer(await txn({ amount: -100 }), savings, 0.4);
    await suggestTransfer(await txn({ amount: -200 }), closed);
    await suggestTransfer(await txn({ amount: -300, categoryId: a.food }), savings);
    const refused = await txn({ amount: -400 });
    await suggestTransfer(refused, savings);
    await pool.query(
      "update public.category_suggestions set status = 'dismissed' where transaction_id = $1",
      [refused],
    );

    const res = await transfers(ownerUser());
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      groups: {
        transfer_account_id: string;
        transfer_account_name: string;
        direction: 'to' | 'from';
        total: number;
        rows: { transaction_id: string; account_name: string }[];
      }[];
    };
    expect(body.groups).toHaveLength(2);
    const to = body.groups.find((group) => group.direction === 'to')!;
    expect(to.transfer_account_id).toBe(savings);
    expect(to.transfer_account_name).toBe('Savings');
    expect(to.total).toBe(-4200);
    expect(to.rows.map((row) => row.transaction_id)).toEqual([out]);
    // Both accounts are named: the row's own and the one it would move to.
    expect(to.rows[0]!.account_name).toBe('Checking');
    const from = body.groups.find((group) => group.direction === 'from')!;
    expect(from.transfer_account_id).toBe(a.accountId);
    expect(from.transfer_account_name).toBe('Checking');
    expect(from.total).toBe(4200);
    expect(from.rows.map((row) => row.transaction_id)).toEqual([into]);
    // "Came from": the row's own account is the one that received the money.
    expect(from.rows[0]!.account_name).toBe('Savings');
  });

  test('accepting one makes the row a transfer: that account\u2019s payee, no category, the other side paired', async () => {
    const savings = await newAccount(a.budgetId, 'Savings');
    const landlord = await newPayee('Landlord');
    const out = await txn({ amount: -7000, payeeId: landlord });
    const into = await txn({ accountId: savings, amount: 7000 });
    await suggestTransfer(out, savings);

    const res = await accept(ownerUser(), [{ transaction_id: out, transfer_account_id: savings }]);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      accepted: number;
      items: { transaction_id: string; transfer_account_id?: string | null }[];
    };
    expect(body.accepted).toBe(1);
    expect(body.items).toEqual([{ transaction_id: out, transfer_account_id: savings }]);

    expect(await rowOf(out)).toEqual({
      category_id: null,
      payee_id: await transferPayeeOf(savings),
      transfer_account_id: savings,
      transfer_transaction_id: into,
    });
    // The other leg was found and is a transfer too: no category, its own side.
    const other = await rowOf(into);
    expect(other.category_id).toBeNull();
    expect(other.transfer_transaction_id).toBe(out);
    expect(other.payee_id).toBe(await transferPayeeOf(a.accountId));

    const { rows } = await pool.query<{ status: string }>(
      'select status from public.category_suggestions where transaction_id = $1 order by rank',
      [out],
    );
    expect(rows.map((row) => row.status)).toEqual(['accepted']);
  });

  test('a key naming a transfer account is not a bundle key: the queue refuses it', async () => {
    // Jev's transfer suggestions live in the Transfers section and are accepted
    // one by one; only a category suggestion repeats as a bundle.
    const savings = await newAccount(a.budgetId, 'Savings');
    const key = Buffer.from(
      JSON.stringify({ payee_id: null, payee_hash: 'a'.repeat(32), category_id: null, transfer_account_id: savings }),
    ).toString('base64url');
    const res = await call(ownerUser(), 'POST', '/categorize/accept', { budget_id: a.budgetId, bundle_key: key });
    expect(res.status).toBe(400);
    expect((await refusal(res)).code).toBe('invalid_input');
  });

  test('undo puts the row back: its own payee again, no other side linked', async () => {
    const savings = await newAccount(a.budgetId, 'Savings');
    const landlord = await newPayee('Landlord');
    const out = await txn({ amount: -7000, payeeId: landlord });
    const into = await txn({ accountId: savings, amount: 7000 });
    await suggestTransfer(out, savings);
    expect((await accept(ownerUser(), [{ transaction_id: out, transfer_account_id: savings }])).status).toBe(200);

    const res = await undo(ownerUser(), [out]);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { restored: number; transaction_ids: string[] };
    expect(body.restored).toBe(1);
    expect(body.transaction_ids).toEqual([out]);

    expect(await rowOf(out)).toEqual({
      category_id: null,
      payee_id: landlord,
      transfer_account_id: null,
      transfer_transaction_id: null,
    });
    const other = await rowOf(into);
    expect(other.transfer_transaction_id).toBeNull();
    expect(other.transfer_account_id).toBeNull();
  });

  test('accepting a transfer whose other leg is gone is refused, and writes nothing', async () => {
    const savings = await newAccount(a.budgetId, 'Savings');
    const into = await txn({ amount: 4200 });
    await suggestTransfer(into, savings);

    const res = await accept(ownerUser(), [{ transaction_id: into, transfer_account_id: savings }]);
    expect(res.status).toBe(409);
    expect((await refusal(res)).code).toBe('categorize_transfer_pair_gone');
    expect(await rowOf(into)).toEqual({
      category_id: null,
      payee_id: null,
      transfer_account_id: null,
      transfer_transaction_id: null,
    });
  });

  test('the option ceiling counts the accounts too, and a start above it is refused', async () => {
    configureSecretBox({ current: 1, keys: new Map([[1, new Uint8Array(32).fill(7)]]) });
    try {
      await saveOwnKey(pool, a.userId, 'sk-or-v1-0123456789abcdef');
      const b = await newBudget('ceiling', a.userId);
      // A second open account is one more option per row (the row's own is not).
      await newAccount(b.budgetId, 'Savings');
      // The fixture brings two assignable categories; fill up to the limit while
      // leaving room for exactly one transfer option.
      await pool.query(
        `insert into public.categories (id, budget_id, group_id, name)
         select gen_short_id(), $1, $2, 'Filler ' || n from generate_series(1, $3::int) n`,
        [b.budgetId, b.groupId, JEV_MAX_OPTIONS - 3],
      );
      const atLimit = await call(ownerUser(), 'POST', '/categorize/run', { budget_id: b.budgetId });
      expect(atLimit.status).toBe(200);
      // One more category pushes the widest question past what Jev accepts.
      await newCategory(b.budgetId, b.groupId, 'One more');
      const over = await call(ownerUser(), 'POST', '/categorize/run', { budget_id: b.budgetId });
      expect(over.status).toBe(409);
      const capped = await refusal(over);
      expect(capped.code).toBe('categorize_too_many_categories');
      expect(capped.max).toBe(JEV_MAX_OPTIONS);
    } finally {
      configureSecretBox(null);
    }
  });

  /*
   * V1..V9 of the server review, each with the case it probes.
   */
  const refuse = (who: IdentityUser, transactionId: string, accountId: string, budgetId = a.budgetId) =>
    call(who, 'POST', '/categorize/transfers/refuse', {
      budget_id: budgetId,
      transaction_id: transactionId,
      transfer_account_id: accountId,
    });

  test('V1: a counterpart that is already another pair’s leg is not a pair, and accept invents no leg', async () => {
    const savings = await newAccount(a.budgetId, 'Savings');
    const card = await newAccount(a.budgetId, 'Card');
    const out = await txn({ amount: -3300, date: '2026-11-10' });
    const leg = await txn({ accountId: card, amount: 3300, date: '2026-11-10' });
    await pool.query(
      'update public.transactions set transfer_account_id = $2, transfer_transaction_id = $3 where id = $1',
      [out, card, leg],
    );
    // Unrelated money in, same amount: the only leg it could pair with is taken.
    const into = await txn({ accountId: savings, amount: 3300, date: '2026-11-11' });
    await suggestTransfer(into, a.accountId);

    const read = (await (await transfers(ownerUser())).json()) as { groups: unknown[] };
    expect(read.groups).toEqual([]);

    const res = await accept(ownerUser(), [{ transaction_id: into, transfer_account_id: a.accountId }]);
    expect(res.status).toBe(409);
    expect((await refusal(res)).code).toBe('categorize_transfer_pair_gone');
    // No phantom leg appeared in the account it named.
    const { rows } = await pool.query<{ id: string }>(
      'select id from public.transactions where account_id = $1 and budget_id = $2',
      [a.accountId, a.budgetId],
    );
    expect(rows.map((row) => row.id)).toEqual([out]);
  });

  test('V5/V6: a row whose best answer is a transfer is only in the Transfers section; refusing it puts an outflow back in the queue', async () => {
    const savings = await newAccount(a.budgetId, 'Savings');
    const out = await txn({ amount: -5400, date: '2026-11-11' });
    await suggestTransfer(out, savings);

    const page = await queueJson(ownerUser());
    expect(page.rows.map((row: { transaction_id: string }) => row.transaction_id)).not.toContain(out);
    const read = (await (await transfers(ownerUser())).json()) as { groups: { rows: { transaction_id: string }[] }[] };
    expect(read.groups.flatMap((group) => group.rows.map((row) => row.transaction_id))).toEqual([out]);

    const res = await refuse(ownerUser(), out, savings);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ refused: true, dismissed: 1 });
    // Gone from the Transfers section, back among the rows that need a category.
    const after = (await (await transfers(ownerUser())).json()) as { groups: unknown[] };
    expect(after.groups).toEqual([]);
    const queue = await queueJson(ownerUser());
    expect(queue.rows.map((row: { transaction_id: string }) => row.transaction_id)).toContain(out);
    // On record, so a later run never offers that account for this row again.
    const stored = await pool.query(
      'select 1 from public.categorize_transfer_refusals where transaction_id = $1 and transfer_account_id = $2 and budget_id = $3',
      [out, savings, a.budgetId],
    );
    expect(stored.rowCount).toBe(1);
    // Asking again is the same answer, with nothing left to remove.
    const again = await refuse(ownerUser(), out, savings);
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ refused: true, dismissed: 0 });
  });

  test('V7: a transfer decision goes stale with its link: the row is visible again and a category accept works', async () => {
    const savings = await newAccount(a.budgetId, 'Savings');
    const out = await txn({ amount: -6100, date: '2026-11-12' });
    await suggestTransfer(out, savings);
    expect((await accept(ownerUser(), [{ transaction_id: out, transfer_account_id: savings }])).status).toBe(200);
    const linked = await rowOf(out);
    const peer = linked.transfer_transaction_id!;

    // The register's own Undo: both legs lose the pointers (the unlink path is
    // exercised in the transfers feature; here its effect is what matters).
    // (payee included: the link pointed it at the account's transfer payee, and
    // the register's Undo puts back the payee the row had — none here.)
    await pool.query(
      'update public.transactions set transfer_account_id = null, transfer_transaction_id = null, payee_id = null where id = any($1::text[])',
      [[out, peer]],
    );
    await pool.query(
      `insert into public.transfer_marks (transaction_id, budget_id, state)
       values ($1, $2, 'manual'), ($3, $2, 'manual')
       on conflict (transaction_id) do update set state = 'manual'`,
      [out, a.budgetId, peer],
    );

    // The other leg leaves (a deleted row the matcher can no longer propose), so
    // the only thing that could still keep this row out of the category queue is
    // its own transfer decision — and a stale one must not.
    await pool.query('update public.transactions set deleted = true where id = $1', [peer]);
    // The stale decision answers for nothing, and the transfer the person
    // undid is not offered again (a stale decision revives category
    // suggestions only): the row is in the category queue, not in Transfers.
    const listed = (await (await transfers(ownerUser())).json()) as { groups: { rows: { transaction_id: string }[] }[] };
    expect(listed.groups.flatMap((group) => group.rows.map((row) => row.transaction_id))).toEqual([]);
    const page = await queueJson(ownerUser());
    expect(page.rows.map((row: { transaction_id: string }) => row.transaction_id)).toContain(out);

    const res = await accept(ownerUser(), [{ transaction_id: out, category_id: a.food }]);
    expect(res.status).toBe(200);
    expect((await rowOf(out)).category_id).toBe(a.food);
  });

  test('V9: undo removes the mark the accept’s unlink created', async () => {
    const savings = await newAccount(a.budgetId, 'Savings');
    const out = await txn({ amount: -7200, date: '2026-11-14' });
    await suggestTransfer(out, savings);
    expect((await accept(ownerUser(), [{ transaction_id: out, transfer_account_id: savings }])).status).toBe(200);

    expect((await undo(ownerUser(), [out])).status).toBe(200);
    const { rows } = await pool.query('select state from public.transfer_marks where transaction_id = $1', [out]);
    expect(rows).toEqual([]);
  });

  test('V9: undo puts back a mark the row already had', async () => {
    const savings = await newAccount(a.budgetId, 'Savings');
    const out = await txn({ amount: -7300, date: '2026-11-15' });
    await pool.query(`insert into public.transfer_marks (transaction_id, budget_id, state) values ($1, $2, 'manual')`, [
      out,
      a.budgetId,
    ]);
    await suggestTransfer(out, savings);
    expect((await accept(ownerUser(), [{ transaction_id: out, transfer_account_id: savings }])).status).toBe(200);

    expect((await undo(ownerUser(), [out])).status).toBe(200);
    const { rows } = await pool.query<{ state: string }>('select state from public.transfer_marks where transaction_id = $1', [out]);
    expect(rows.map((row) => row.state)).toEqual(['manual']);
  });

  test('V2: an off-budget or closed account is never the transfer answer the page shows', async () => {
    const broker = await newAccount(a.budgetId, 'Broker', { onBudget: false });
    const closed = await newAccount(a.budgetId, 'Old card', { closed: true });
    const outBroker = await txn({ amount: -2600, date: '2026-11-16' });
    const outClosed = await txn({ amount: -2700, date: '2026-11-16' });
    await suggestTransfer(outBroker, broker);
    await suggestTransfer(outClosed, closed);

    const read = (await (await transfers(ownerUser())).json()) as { groups: unknown[] };
    expect(read.groups).toEqual([]);
  });
});

describe.skipIf(!dbReady)('payee group review',()=>{
  const classification = (name: string, category_id: string) => ({ category_id, expected_count: 1, payee_names: [name] });

  test('accepting classifications applies each category only to the reviewed pending identities, with one Undo', async () => {
    const { createCategorizeActivities } = await import('./activities');
    const { createJobContext, runsForSubjects } = await import('../jobs');
    const { GROUP_JOB } = await import('./job');
    const budgetId = a.budgetId;
    const ride = await newPayee('Ride');
    const taxi = await newPayee('Taxi');
    const market = await newPayee('Market');
    const first = await txn({ payeeId: ride });
    const alias = await txn({ payeeId: taxi });
    const second = await txn({ payeeId: market });
    const history = await txn({ payeeId: ride, categoryId: a.dining });
    const unrelated = await txn({ payeeId: await newPayee('Ride Extra'), importPayeeName: 'Ride Extra' });
    await pool.query("update payees set default_category_id=$3, group_source='user' where budget_id=$1 and id=$2", [budgetId, market, a.food]);
    const read = async () => {
      const { rows } = await pool.query(
        `select t.id, t.payee_id, t.category_id, p.default_category_id from transactions t
          join payees p on p.id=t.payee_id and p.budget_id=t.budget_id where t.budget_id=$1`, [budgetId],
      );
      return Object.fromEntries(rows.map(({ id, ...values }) => [id, values]));
    };
    const before = await read();
    const body = {
      budget_id: budgetId,
      classifications: [
        { payee_names: ['Ride', 'Taxi'], category_id: a.food, expected_count: 2 },
        classification('Market', a.dining),
      ],
    };
    const preview = await call(ownerUser(), 'POST', '/categorize/groups/preview-classifications', body);
    expect(preview.status).toBe(200);
    const { revision } = await preview.json();
    const submitted = await call(ownerUser(), 'POST', '/categorize/groups/submit', { ...body, revision, action: 'apply' });
    expect(submitted.status).toBe(200);
    const { run_id: runId } = await submitted.json();
    try {
      const { active } = await runsForSubjects(pool, GROUP_JOB, [budgetId]);
      const worker = createCategorizeActivities(pool, (id, run) => run(createJobContext(pool, { runId: id, attemptNo: 1 })));
      const apply = () => worker.payeeGroupWork({ runId, budgetId, input: active[0].input });
      expect(await apply()).toEqual({ changed: 3 });
      expect(await apply()).toEqual({ changed: 3 });
      expect(await read()).toEqual({
        [first]: { payee_id: ride, category_id: a.food, default_category_id: a.food },
        [alias]: { payee_id: taxi, category_id: a.food, default_category_id: a.food },
        [second]: { payee_id: market, category_id: a.dining, default_category_id: a.food },
        [history]: { ...before[history], default_category_id: a.food },
        [unrelated]: before[unrelated],
      });
      const undo = await call(ownerUser(), 'POST', '/categorize/groups/undo', { budget_id: budgetId, run_id: runId });
      expect(await undo.json()).toEqual({ restored: 3 });
      expect(await read()).toEqual(before);
    } finally {
      await pool.query('delete from jobs.job_runs where id=$1 and subject_key=$2', [runId, budgetId]);
    }
  });

  test('overlapping, stale, or changed classification batches leave every payee untouched', async () => {
    const { applyClassifications } = await import('./group-store');
    const b = a.budgetId;
    const first = classification('Ride', a.food);
    const second = classification('Cafe', a.dining);
    const items = [first, second];
    const preview = (classifications: typeof items) =>
      call(ownerUser(), 'POST', '/categorize/groups/preview-classifications', { budget_id: b, classifications });
    await txn({ payeeId: await newPayee('Ride') });
    const id = await txn({ payeeId: await newPayee('Cafe') });
    expect((await preview([first, first])).status).toBe(409);
    expect((await preview([first, { ...second, expected_count: 2 }])).status).toBe(409);
    const { revision } = await (await preview(items)).json();
    const apply = (batch = items) => applyClassifications(pool, newId(), b, batch, revision);
    await expect(apply([first, { ...second, category_id: a.food }])).rejects.toThrow('Preview changed');
    await pool.query('update transactions set amount=amount-1 where budget_id=$1 and id=$2', [b, id]);
    await expect(apply()).rejects.toThrow('Preview changed');
    await pool.query('update categories set hidden=true where budget_id=$1 and id=$2', [b, a.dining]);
    await expect(apply()).rejects.toThrow('Invalid category');
    expect((await pool.query('select id from transactions where budget_id=$1 and category_id is null', [b])).rowCount).toBe(2);
    expect((await pool.query('select id from payees where budget_id=$1 and default_category_id is not null', [b])).rowCount).toBe(0);
  });

  test('Auto totals include categorized history but a mixed payee has no single category', async () => {
    const payeeId = await newPayee('Local store');
    await txn({ payeeId, categoryId: a.food });
    await txn({ payeeId, categoryId: a.dining, date: '2026-12-21', amount: -7500 });
    const response = await call(ownerUser(), 'GET', '/categorize/groups?budget_id=' + a.budgetId);
    expect(await response.json()).toMatchObject({ groups: [
      { count: 2, pending_count: 0, source: 'auto', total: -10000, last_date: '2026-12-21', assigned_category_id: null },
    ] });
  });

  test('an upgrade preserves the last consolidation list across the first category lookup', async () => {
    const { storeSuggestions, readSuggestions } = await import('./group-store');
    const members = ['Cafe A', 'Cafe B'];
    const rules = members.map((condition) => ({ match_type: 'is' as const, condition, weight: 0 }));
    const proposal = { name: 'Cafe', members, rules, confidence: 0.91, category_id: a.food, category_confidence: 0.99 };
    const migration = await Bun.file(import.meta.dir + '/../../db/migrations/0013_preserve_payee_suggestions.sql').text();
    await pool.query(`insert into jobs.job_runs(job_type,subject_key,instance_id,status,result)
      values ('payee_group',$1,'test','succeeded',$2::jsonb)`, [a.budgetId, JSON.stringify({ suggestions: [proposal] })]);
    try {
      await pool.query(migration);
      await storeSuggestions(pool, a.budgetId, [], [{ name: 'Cafe', rules, include_categorized: false }]);
      expect((await readSuggestions(pool, a.budgetId))?.suggestions).toEqual([
        { name: 'Cafe', members, rules, confidence: 0.91, category_id: null },
      ]);
      await storeSuggestions(pool, a.budgetId, []);
      await pool.query(migration);
      expect((await readSuggestions(pool, a.budgetId))?.suggestions).toEqual([]);
    } finally {
      await pool.query("delete from jobs.job_runs where subject_key=$1 and job_type='payee_group'", [a.budgetId]);
    }
  });

  test('selecting payees follows their stored identities, even when a different payee uses the same bank description', async () => {
    const { groupPreview, applyGroup } = await import('./group-store');
    const first = await txn({ payeeId: await newPayee('Uber'), importPayeeName: 'DL *UberRides' });
    const second = await txn({ payeeId: await newPayee('Taxi'), importPayeeName: 'Meter' });
    const third = await txn({ payeeId: await newPayee('Other'), importPayeeName: 'Uber' });
    const draft = {
      budget_id: a.budgetId, name: 'Uber', payee_names: ['Uber'],
      rules: [{ match_type: 'is' as const, condition: 'Uber' }], include_categorized: false,
    };
    expect((await groupPreview(pool, draft)).rows.map((r) => r.id)).toEqual([first]);
    const two = { ...draft, name: 'Rides', payee_names: ['Uber', 'Taxi'],
      rules: [...draft.rules, { match_type: 'is' as const, condition: 'Taxi' }] };
    const view = await groupPreview(pool, two);
    expect(view.rows.map((r) => r.id).sort()).toEqual([first, second].sort());
    await applyGroup(pool, newId(), { ...two, revision: view.revision, category_only: true, category_id: a.food });
    const { rows } = await pool.query('select id from transactions where budget_id=$1 and category_id is null', [a.budgetId]);
    expect(rows).toEqual([{ id: third }]);
  });

  test('an app from before field rules sends a rule back as the expression it was given: the payee keeps its one rule', async () => {
    const { applyGroup, groupPreview, withFieldRules } = await import('./group-store');
    const rides = await newPayee('Rides');
    const added = await call(ownerUser(), 'POST', `/payees/${rides}/rename-rules?budget_id=${a.budgetId}`, { match_type: 'field', condition: '{"document":"11222333000181"}' });
    const { condition } = (await added.json()) as { condition: string };
    await txn({ payeeId: await newPayee('Uber'), importPayeeName: 'Uber' });
    const sent = {
      budget_id: a.budgetId, name: 'Rides', include_categorized: false,
      rules: [{ match_type: 'metadata' as const, condition, weight: 3 }, { match_type: 'is' as const, condition: 'Uber', weight: 0 }],
    };
    const view = await groupPreview(pool, await withFieldRules(pool, sent));
    expect(view.rows).toHaveLength(1);
    await applyGroup(pool, newId(), { ...sent, revision: view.revision, category_id: a.food });
    const { rows } = await pool.query('select match_type,condition,weight from payee_renaming_rules where budget_id=$1 order by match_type', [a.budgetId]);
    expect(rows).toEqual([
      { match_type: 'field', condition: '{"document":"11222333000181"}', weight: 3 },
      { match_type: 'is', condition: 'Uber', weight: 0 },
    ]);
  });

  test('undoing a history entry restores its weights and aliases while the rest of a batch can still be undone', async () => {
    const { applyMerges, undoGroup } = await import('./group-store');
    const items = [];
    for (const name of ['Ride', 'Market']) {
      const members = [name + ' A', name + ' B'];
      for (const alias of members) await txn({ payeeId: await newPayee(alias), importPayeeName: alias });
      items.push({
        name, members, include_categorized: true, source: 'jev' as const,
        rules: members.map((condition) => ({ condition, match_type: 'is' as const, weight: 10 })),
      });
    }
    const run = newId();
    await applyMerges(pool, run, a.budgetId, items);
    const rules = async () => (await pool.query(
      'select condition,weight from payee_renaming_rules where budget_id=$1 order by condition', [a.budgetId],
    )).rows;
    expect(await rules()).toHaveLength(4);
    const { rows } = await pool.query("select id from payee_merges where budget_id=$1 and target_name_after='Ride'", [a.budgetId]);
    const response = await call(ownerUser(), 'POST', '/payees/merge-undo', { budget_id: a.budgetId, merge_id: rows[0].id });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ restored_rules: 2, restored_transactions: 2 });
    expect(await rules()).toEqual([{ condition: 'Market A', weight: 10 }, { condition: 'Market B', weight: 10 }]);
    expect(await undoGroup(pool, a.budgetId, run)).toEqual({ restored: 2 });
    expect(await rules()).toEqual([]);
  });

  test('a reviewed choice between conflicting defaults is reversible', async () => {
    const { applyMerges, groupPreview, undoGroup } = await import('./group-store');
    const members = ['Uber', 'Uber Trip'];
    const first = await newPayee(members[0]);
    const second = await newPayee(members[1]);
    await txn({ payeeId: first, importPayeeName: members[0] });
    await txn({ payeeId: second, importPayeeName: members[1] });
    await pool.query('update payees set default_category_id=case when id=$1 then $2 else $3 end where id in ($1,$4) and budget_id=$5',
      [first, a.food, a.dining, second, a.budgetId]);
    const draft = { name: members[0], rules: members.map((condition) => ({ condition, match_type: 'is' as const })), include_categorized: true };
    const preview = await groupPreview(pool, { budget_id: a.budgetId, ...draft });
    expect(preview.defaults).toHaveLength(2);
    const run = newId();
    await applyMerges(pool, run, a.budgetId, [{ ...draft, members, revision: preview.revision, resolve_default: a.dining }]);
    const answer = async () => (await pool.query('select default_category_id from payees where id=$1 and budget_id=$2', [first, a.budgetId])).rows[0].default_category_id;
    expect(await answer()).toBe(a.dining);
    expect(await undoGroup(pool, a.budgetId, run)).toEqual({ restored: 2 });
    expect(await answer()).toBe(a.food);
  });

  test('raw payees stay in review after categorization, consolidated ones only while payments need categories', async () => {
    const { applyMerges, applyGroup, groupPreview, waitingGroups, undoGroup } = await import('./group-store');
    const names = ['Ride 1', 'Ride 2'];
    const [first, second] = await Promise.all(names.map((name) => newPayee(name)));
    const paid = await txn({ payeeId: first, importPayeeName: names[0], categoryId: a.food });
    const waiting = await txn({ payeeId: second, importPayeeName: names[1] });
    const queue = () => waitingGroups(pool, a.budgetId);
    const directory = async () => {
      const result = await call(ownerUser(), 'GET', '/payees?budget_id=' + a.budgetId);
      return payeeAdminRowSchema.array().parse(await result.json()).find((p) => p.name === names[0]);
    };
    expect(await directory()).toMatchObject({ consolidated_source: null });
    expect(await queue()).toMatchObject([
      { name: names[0], pending_count: 0, source: 'auto', total: -2500, last_date: '2026-11-20', assigned_category_id: a.food },
      { name: names[1], pending_count: 1, source: 'auto', total: -2500, last_date: '2026-11-20', assigned_category_id: null },
    ]);
    const run = newId();
    const rules = names.map((condition) => ({ condition, match_type: 'is' as const }));
    await applyMerges(pool, run, a.budgetId, [
      { name: names[0], rules, members: names, include_categorized: true, source: 'jev' },
    ]);
    expect(await directory()).toMatchObject({ consolidated_source: 'jev' });
    expect(await queue()).toMatchObject([{ name: names[0], pending_count: 1, count: 1, source: 'jev' }]);
    const draft = { budget_id: a.budgetId, name: names[0], rules: [rules[0]], include_categorized: false };
    const preview = await groupPreview(pool, draft);
    expect(preview.rows.map((r) => r.id)).toEqual([waiting]);
    const category = newId();
    await applyGroup(pool, category, { ...draft, revision: preview.revision, category_only: true, category_id: a.dining });
    expect(await queue()).toEqual([]);
    const result = await pool.query('select id,category_id from transactions where budget_id=$1', [a.budgetId]);
    expect(Object.fromEntries(result.rows.map((r) => [r.id, r.category_id]))).toEqual({ [paid]: a.food, [waiting]: a.dining });
    await undoGroup(pool, a.budgetId, category);
    await undoGroup(pool, a.budgetId, run);
    expect(await directory()).toMatchObject({ consolidated_source: null });
    expect(await queue()).toHaveLength(2);
  });

  test('a targeted Jev request considers just the selected identities and preserves other proposals', async () => {
    const { suggestGroups } = await import('./group-suggestions');
    const { storeSuggestions, readSuggestions, applyMerges, undoGroup } = await import('./group-store');
    const selected = ['DL Ride', 'Taxi *Service'];
    const ids = new Map<string, string>();
    for (const name of [...selected, 'Taxi *Other']) {
      const id = await newPayee(name);
      ids.set(name, id);
      await txn({ payeeId: id, importPayeeName: name, categoryId: a.food });
    }
    // Explicit selections can include saved identities with their own matching rules.
    const ruled = ids.get(selected[1])!;
    await pool.query("update payees set group_source='user' where budget_id=$1 and id=$2", [a.budgetId, ruled]);
    await pool.query(
      "insert into payee_renaming_rules (budget_id,payee_id,condition,match_type,weight) values ($1,$2,$3,'is',25)",
      [a.budgetId, ruled, selected[1]],
    );
    const prior = { name: 'ABC', category_id: null, rules: [{ match_type: 'is' as const, condition: 'ABC' }], members: ['ABC', 'ABC 2'] };
    await storeSuggestions(pool, a.budgetId, [prior]);
    configureSecretBox({ current: 1, keys: new Map([[1, new Uint8Array(32).fill(7)]]) });
    try {
      await saveOwnKey(pool, a.userId, 'sk-or-v1-0123456789abcdef');
      const provider = (async (_url: unknown, init: RequestInit) => {
        const { state, questions } = JSON.parse(String(init.body));
        expect(state.payments.map((p: { payee: string }) => p.payee).sort()).toEqual(selected);
        const criteria = questions.category.criteria;
        const id = criteria.skip ? Object.keys(criteria).find((k) => criteria[k] === selected[0])! : '0';
        return Response.json({ answers: { category: { type: 'choice', probabilities: { [id]: 0.95 } } } });
      }) as typeof fetch;
      const result = await suggestGroups(pool, a.budgetId, () => {}, undefined, provider, selected);
      expect(result[0].members?.sort()).toEqual(selected);
      await storeSuggestions(pool, a.budgetId, result, undefined, selected);
      expect((await readSuggestions(pool, a.budgetId))?.suggestions).toEqual([...result, prior]);
      const run = newId();
      const ruleOwner = async () => (await pool.query(
        'select payee_id, weight from payee_renaming_rules where budget_id=$1 and condition=$2',
        [a.budgetId, selected[1]],
      )).rows;
      expect(await applyMerges(pool, run, a.budgetId, [{
        ...result[0], members: selected, source: 'jev', include_categorized: true, category_id: undefined,
      }])).toBe(2);
      expect(await ruleOwner()).toEqual([{ payee_id: ids.get(selected[0]), weight: 25 }]);
      expect(await undoGroup(pool, a.budgetId, run)).toEqual({ restored: 2 });
      expect(await ruleOwner()).toEqual([{ payee_id: ruled, weight: 25 }]);
      await storeSuggestions(pool, a.budgetId, [], undefined, selected);
      expect((await readSuggestions(pool, a.budgetId))?.suggestions).toEqual([prior]);
      expect(await suggestGroups(pool, a.budgetId, () => {}, undefined, provider, ['DL Ride', 'Unknown'])).toEqual([]);
    } finally {
      configureSecretBox(null);
    }
  });

  test('batch merge keeps groups separate, preserves categories, and undoes the entire selection', async () => {
    const { applyMerges, undoGroup, groupPreview } = await import('./group-store');
    const items = [];
    for (const name of ['Uber', 'Amazon']) {
      const members = [name + ' A', name + ' B'];
      for (const member of members) await txn({ payeeId: await newPayee(member), importPayeeName: member });
      items.push({
        name,
        members,
        include_categorized: false,
        rules: members.map((condition) => ({ match_type: 'is' as const, condition, weight: 0 })),
      });
    }
    const rows = async () =>
      (
        await pool.query(
          `select p.name,t.category_id from transactions t join payees p on p.id=t.payee_id
        where t.budget_id=$1 order by p.name`,
          [a.budgetId],
        )
      ).rows;
    const before = await rows();
    await expect(applyMerges(pool, newId(), a.budgetId, [items[0], items[0]])).rejects.toThrow();
    expect(await rows()).toEqual(before);
    const id = newId();
    expect(await applyMerges(pool, id, a.budgetId, items)).toBe(4);
    expect(await applyMerges(pool, id, a.budgetId, items)).toBe(4);
    expect(await rows()).toEqual(['Amazon', 'Amazon', 'Uber', 'Uber'].map((name) => ({ name, category_id: null })));
    const merged = await groupPreview(pool, {
      budget_id: a.budgetId,
      name: 'Uber',
      rules: [{ match_type: 'is', condition: 'Uber' }],
      include_categorized: false,
    });
    expect(merged.rows).toHaveLength(2);
    expect(await undoGroup(pool, a.budgetId, id)).toEqual({ restored: 4 });
    expect(await rows()).toEqual(before);
  });

  test('create saves each selected payee with its own rule, next to a merge, and one Undo takes all of it back', async () => {
    const { applyMerges, undoGroup, waitingGroups } = await import('./group-store');
    const names = ['Bakery', 'Uber A', 'Uber B'];
    for (const name of names) await txn({ payeeId: await newPayee(name), importPayeeName: name });
    const item = (name: string, members: string[]) => ({
      name, members, include_categorized: false, source: 'user' as const, unique_name: true,
      payee_names: members, rules: members.map((condition) => ({ match_type: 'is' as const, condition, weight: 0 })),
    });
    const rules = async () => (await pool.query(
      `select p.name, r.condition from payee_renaming_rules r join payees p on p.id=r.payee_id
        where r.budget_id=$1 order by r.condition`, [a.budgetId])).rows;
    const queue = async () => (await waitingGroups(pool, a.budgetId)).map((g) => [g.name, g.source]).sort();
    const before = await queue();
    const run = newId();
    expect(await applyMerges(pool, run, a.budgetId, [item('Bakery', ['Bakery']), item('Uber', ['Uber A', 'Uber B'])])).toBe(3);
    expect(await rules()).toEqual([
      { name: 'Bakery', condition: 'Bakery' }, { name: 'Uber', condition: 'Uber A' }, { name: 'Uber', condition: 'Uber B' },
    ]);
    expect(await queue()).toEqual([['Bakery', 'user'], ['Uber', 'user']]);
    expect(await undoGroup(pool, a.budgetId, run)).toEqual({ restored: 3 });
    expect(await rules()).toEqual([]);
    expect(await queue()).toEqual(before);
    await expect(applyMerges(pool, newId(), a.budgetId, [item('Bakery', ['Bakery', 'Gone'])])).rejects.toThrow('outdated');
  });

  test('create, undo and create again under the same new name, unless the payee was used in between', async () => {
    const { applyMerges, undoGroup } = await import('./group-store');
    await txn({ payeeId: await newPayee('MKT 12'), importPayeeName: 'MKT 12' });
    const item = {
      name: 'Market', members: ['MKT 12'], payee_names: ['MKT 12'], include_categorized: false, unique_name: true,
      rules: [{ match_type: 'is' as const, condition: 'MKT 12', weight: 0 }],
    };
    const live = async () =>
      (await pool.query('select name from payees where budget_id=$1 and not deleted order by name', [a.budgetId])).rows.map((p) => p.name);
    const before = await live();
    for (let i = 0; i < 2; i++) {
      const run = newId();
      expect(await applyMerges(pool, run, a.budgetId, [item])).toBe(1);
      expect(await live()).toContain('Market');
      expect(await undoGroup(pool, a.budgetId, run)).toEqual({ restored: 1 });
      expect(await live()).toEqual(before);
    }
    const run = newId();
    await applyMerges(pool, run, a.budgetId, [item]);
    const { rows } = await pool.query("select id from payees where budget_id=$1 and name='Market' and not deleted", [a.budgetId]);
    await txn({ payeeId: rows[0].id, importPayeeName: 'Other' });
    await undoGroup(pool, a.budgetId, run);
    expect(await live()).toContain('Market');
  });

  const named = (members: string[]) => members.map((condition) => ({ match_type: 'is' as const, condition, weight: 0 }));

  test('a created payee keeps the category Jev suggested for it, and the undo puts the suggestion back', async () => {
    const { applyMerges, readSuggestions, storeSuggestions, undoGroup } = await import('./group-store');
    const members = ['AMZ A', 'AMZ B'];
    for (const name of [...members, 'Bakery']) await txn({ payeeId: await newPayee(name), importPayeeName: name });
    const merge = { name: 'Amazon', rules: named(members), members, category_id: a.food, category_confidence: 0.91 };
    const single = { name: 'Bakery', rules: named(['Bakery']), payee_names: ['Bakery'], members: ['Bakery'], category_id: a.dining, category_confidence: 0.7 };
    await storeSuggestions(pool, a.budgetId, [merge, single], [merge, single].map((s) => ({ ...s, include_categorized: false })));
    const hints = async () =>
      Object.fromEntries((await readSuggestions(pool, a.budgetId))!.category_suggestions.map((s) => [s.name, s]));
    const before = await hints();
    const item = (from: typeof merge | typeof single, name = from.name) => ({
      name, members: from.members, rules: from.rules, payee_names: 'payee_names' in from ? from.payee_names : undefined,
      include_categorized: false, unique_name: name !== 'Bakery',
    });
    const run = newId();
    await applyMerges(pool, run, a.budgetId, [item(merge), item(single, 'Padaria')]);
    expect(await hints()).toEqual({
      Amazon: { ...merge, rules: named(['Amazon']), payee_names: ['Amazon'], members: ['Amazon'] },
      Padaria: { ...single, name: 'Padaria', rules: named(['Padaria']), payee_names: ['Padaria'], members: ['Padaria'] },
    });
    await undoGroup(pool, a.budgetId, run);
    expect(await hints()).toEqual(before);
    // Edited rules are another selection: nothing was suggested for it.
    await applyMerges(pool, newId(), a.budgetId, [{ ...item(merge), rules: [...merge.rules, ...named(['AMZ C'])] }]);
    expect(Object.keys(await hints())).toEqual(['Bakery']);
  });

  test('creating with a category is one step: pending payments only unless asked, and one Undo for both', async () => {
    const { applyMerges, groupPreview, undoGroup } = await import('./group-store');
    const members = ['Ride A', 'Ride B'];
    const [first, second] = await Promise.all(members.map((name) => newPayee(name)));
    const done = await txn({ payeeId: first, importPayeeName: members[0], categoryId: a.dining });
    const open = await txn({ payeeId: second, importPayeeName: members[1] });
    const state = async () =>
      Object.fromEntries(
        (await pool.query(
          'select t.id, p.name, t.category_id from transactions t join payees p on p.id=t.payee_id where t.budget_id=$1', [a.budgetId],
        )).rows.map((r) => [r.id, [r.name, r.category_id]]),
      );
    const before = await state();
    const draft = { name: 'Ride', rules: named(members), include_categorized: true };
    const reviewed = async (recategorize: boolean) => ({
      ...draft, members, unique_name: true, category_id: a.food, recategorize,
      revision: (await groupPreview(pool, { budget_id: a.budgetId, ...draft })).revision,
    });
    for (const recategorize of [false, true]) {
      const run = newId();
      expect(await applyMerges(pool, run, a.budgetId, [await reviewed(recategorize)])).toBe(2);
      expect(await state()).toEqual({ [done]: ['Ride', recategorize ? a.food : a.dining], [open]: ['Ride', a.food] });
      expect(await undoGroup(pool, a.budgetId, run)).toEqual({ restored: 2 });
      expect(await state()).toEqual(before);
    }
    // The same step undone from the history of Payees.
    await applyMerges(pool, newId(), a.budgetId, [await reviewed(true)]);
    const { rows } = await pool.query('select id from payee_merges where budget_id=$1 and reverted_at is null', [a.budgetId]);
    const res = await call(ownerUser(), 'POST', '/payees/merge-undo', { budget_id: a.budgetId, merge_id: rows[0].id });
    expect(res.status).toBe(200);
    expect(await state()).toEqual(before);
    const foreign = { ...(await reviewed(false)), category_id: newId() };
    const refused = await call(ownerUser(), 'POST', '/categorize/groups/submit', { budget_id: a.budgetId, action: 'merge', merges: [foreign] });
    expect(refused.status).toBe(400);
  });

  test('joining a saved payee keeps it after the undo, and a rule held elsewhere is refused with its payee', async () => {
    const { applyMerges, undoGroup } = await import('./group-store');
    const uber = await newPayee('Uber');
    await pool.query("update payees set group_source='user' where id=$1", [uber]);
    for (const name of ['Uber A', 'Uber B', 'Cab']) await txn({ payeeId: await newPayee(name), importPayeeName: name });
    await pool.query(
      "insert into payee_renaming_rules (budget_id,payee_id,condition,match_type) values ($1,$2,'CAB','is')", [a.budgetId, uber]);
    const item = (name: string, members: string[]) => ({
      name, members, include_categorized: false, unique_name: false,
      rules: members.map((condition) => ({ match_type: 'is' as const, condition, weight: 0 })),
    });
    const res = await call(ownerUser(), 'POST', '/categorize/groups/submit', {
      budget_id: a.budgetId, action: 'merge', merges: [item('Cab', ['Cab'])],
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'rename_rule_exists', params: { name: 'Uber' } });
    const run = newId();
    expect(await applyMerges(pool, run, a.budgetId, [item('Uber', ['Uber A', 'Uber B'])])).toBe(2);
    const onUber = async () => (await pool.query('select count(*)::int n from transactions where payee_id=$1', [uber])).rows[0].n;
    expect(await onUber()).toBe(2);
    await undoGroup(pool, a.budgetId, run);
    expect(await onUber()).toBe(0);
    expect((await pool.query('select deleted from payees where id=$1', [uber])).rows[0].deleted).toBe(false);
  });

  test('a creation under the name of another payee is refused before a job starts, and joins it only when asked to', async () => {
    const { applyMerges } = await import('./group-store');
    for (const name of ['Market', 'MKT 12', 'MKT 34']) await txn({ payeeId: await newPayee(name), importPayeeName: name });
    const item = (name: string, member: string, unique_name = true) => ({
      name, members: [member], include_categorized: false, unique_name,
      payee_names: [member], rules: [{ match_type: 'is' as const, condition: member, weight: 0 }],
    });
    const submit = (...merges: unknown[]) =>
      call(ownerUser(), 'POST', '/categorize/groups/submit', { budget_id: a.budgetId, action: 'merge', merges });
    for (const merges of [[item('market', 'MKT 12')], [item('New', 'MKT 12'), item('new', 'MKT 34', false)]]) {
      const res = await submit(...merges);
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ code: 'payee_name_exists' });
    }
    await expect(applyMerges(pool, newId(), a.budgetId, [item('Market', 'MKT 12')])).rejects.toThrow('already exists');
    expect(await applyMerges(pool, newId(), a.budgetId, [item('Market', 'MKT 12', false)])).toBe(1);
    expect((await submit(item('MKT 34', 'MKT 34'))).status).toBe(200);
  });

  test('categorize alone keeps both payee identities and learns defaults without a merge', async () => {
    const { applyGroup, undoGroup, groupPreview } = await import('./group-store');
    const members = ['Uber Trip', 'Uber Tips'];
    for (const member of members) await txn({ payeeId: await newPayee(member), importPayeeName: member });
    const draft = {
      budget_id: a.budgetId,
      name: 'Uber',
      rules: members.map((condition) => ({ match_type: 'is' as const, condition })),
      include_categorized: false,
    };
    const { revision } = await groupPreview(pool, draft);
    const run = newId();
    const read = async () =>
      (
        await pool.query(
          'select p.name,t.category_id,p.default_category_id from transactions t join payees p on p.id=t.payee_id where t.budget_id=$1 order by p.name',
          [a.budgetId],
        )
      ).rows;
    const before = await read();
    expect(await applyGroup(pool, run, { ...draft, revision, category_id: a.food, category_only: true })).toBe(2);
    expect(await read()).toEqual(before.map((r) => ({ ...r, category_id: a.food, default_category_id: a.food })));
    await undoGroup(pool, a.budgetId, run);
    expect(await read()).toEqual(before);
  });

  test('merge never asks for a category, and explicit category requests keep notes through evidence retries', async () => {
    const { suggestGroups } = await import('./group-suggestions');
    configureSecretBox({ current: 1, keys: new Map([[1, new Uint8Array(32).fill(7)]]) });
    try {
      await saveOwnKey(pool, a.userId, 'sk-or-v1-0123456789abcdef');
      for (const name of ['Uber Trip', 'Uber Tips']) {
        await txn({ payeeId: await newPayee(name), importPayeeName: name });
      }
      await pool.query('update categories set note=$1 where budget_id=$2 and id=$3', ['Include Uber',a.budgetId,a.food]);
      await pool.query(`insert into category_notes (budget_id,category_id,month,note) values
        ($1,$2,'2026-11-01','November rides'), ($1,$2,'2026-12-01','Holiday travel')`,[a.budgetId,a.food]);
      let rejected = 0;
      let categoryCalls = 0;
      const provider = (async (_url: unknown, init: RequestInit) => {
        const { state, questions } = JSON.parse(String(init.body));
        if (state.payments) {
          rejected++;
          return Response.json({ error: { message: 'max_tokens_exceeded' } }, { status: 400 });
        }
        const options = questions.category.criteria;
        if (options[a.food]) {
          categoryCalls++;
          expect(options[a.food]).toContain('Include Uber');
          expect(options[a.food]).toContain('November rides');
          expect(options[a.food]).not.toContain('Holiday travel');
        }
        const id = options.skip ? Object.keys(options).find(k => options[k] === 'Uber')! : options['10'] ? '10' : a.food;
        return Response.json({ answers: { category: { type: 'choice', probabilities: { [id]: 0.93 } } } });
      }) as typeof fetch;
      const [group] = await suggestGroups(pool, a.budgetId, () => {}, undefined, provider);
      expect(group).toMatchObject({ name: 'Uber', category_id: null, confidence: 0.93 });
      expect(categoryCalls).toBe(0);
      expect(group.category_confidence).toBeUndefined();
      expect(group.rules.map(r => r.condition).sort()).toEqual(['Uber Tips', 'Uber Trip']);
      expect(group.rules.map(r => r.weight)).toEqual([10, 10]);
      const selection = { name: 'Uber', rules: group.rules, include_categorized: false };
      const [category] = await suggestGroups(pool, a.budgetId, () => {}, selection, provider);
      expect(category).toMatchObject({ category_id: a.food, category_confidence: 0.93, rules: group.rules });
      expect(rejected).toBe(3);
      expect(categoryCalls).toBe(1);
    } finally {
      configureSecretBox(null);
    }
  });

  test('a merge covers Amazon variants once, and category requests keep other names and merge proposals intact', async () => {
    const { suggestGroups } = await import('./group-suggestions');
    const { storeSuggestions, readSuggestions, waitingGroups, applyMerges, undoGroup } = await import('./group-store');
    const aliases = ['Amazon Marketplace', 'Amazon Serviços de Var', 'Amazon Digital', 'Amazonprimebr', 'EBN *AMAZON RETAIL', 'AMAZON MARKETPLACE'];
    const names = [...aliases, 'Coffee', 'Ice cream'];
    for(const name of names) await txn({payeeId: await newPayee(name), importPayeeName:name});
    await pool.query('update categories set note=$1 where id=$2 and budget_id=$3',['Budget note',a.food,a.budgetId]);
    await pool.query('update categories set note=$1 where id=$2 and budget_id=$3',['Private context',other.food,other.budgetId]);
    const inputs: {name:string; payees:string[]; notes:boolean}[] = [];
    const provider = (async (_url:unknown, init:RequestInit) => {
      const {questions,state} = JSON.parse(String(init.body));
      const criteria = questions.category.criteria;
      const notes = String(init.body).includes('Budget note');
      expect(String(init.body)).not.toContain('Private context');
      const id = criteria.skip ? Object.keys(criteria).find((id) => criteria[id] === 'Amazon')! : criteria['10'] ? '0' : a.food;
      inputs.push({ name:state.name ?? 'merge',payees:state.payments.map((row:{payee:string})=>row.payee),notes });
      return Response.json({answers:{category:{type:'choice', probabilities:{[id]:0.96}}}});
    }) as typeof fetch;
    configureSecretBox({ current:1, keys: new Map([[1,new Uint8Array(32).fill(5)]]) });
    try {
      await saveOwnKey(pool,a.userId,'sk-or-v1-0123456789abcdef');
      const merges = await suggestGroups(pool, a.budgetId,()=>{},undefined,provider);
      expect(merges).toHaveLength(1);
      expect(merges[0].members?.sort()).toEqual([...aliases].sort());
      expect(merges[0].category_id).toBeNull();
      expect(inputs.map((x)=>x.notes)).toEqual([false,false]);
      await storeSuggestions(pool,a.budgetId,merges);
      const visible = [
        {name:'Amazon',rules:merges[0].rules,include_categorized:false},
        {name:'Coffee',rules:[{match_type:'is' as const,condition:'Coffee'}],include_categorized:false},
      ];
      const categories = await suggestGroups(pool,a.budgetId,()=>{},visible,provider);
      expect(inputs.slice(2).map((x)=>x.name).sort()).toEqual(['Amazon','Coffee']);
      expect(inputs.slice(2).every((x)=>x.notes && !x.payees.includes('Ice cream'))).toBe(true);
      expect(categories.every((x)=>x.category_id===a.food && x.confidence == null)).toBe(true);
      await storeSuggestions(pool,a.budgetId,categories,visible);
      const response=await call(ownerUser(),'GET','/categorize/groups?budget_id='+a.budgetId);
      expect(response.status).toBe(200);
      const page=await response.json() as {suggestions:unknown[];category_suggestions:unknown[]};
      expect(page.suggestions).toHaveLength(1);
      expect(page.category_suggestions).toHaveLength(2);
      expect(JSON.stringify(page)).not.toContain('Budget note');
      expect(await readSuggestions(pool,other.budgetId)).toBeUndefined();
      await storeSuggestions(pool,a.budgetId,[],[visible[1]]);
      const after=await readSuggestions(pool,a.budgetId);
      expect(after?.category_suggestions.map((s)=>s.name)).toEqual(['Amazon']);
      expect(after?.suggestions).toHaveLength(1);
      const run=newId();
      expect(await applyMerges(pool,run,a.budgetId,[{...visible[0],members:aliases,source:'jev'}])).toBe(aliases.length);
      // The suggestion follows the aliases to the payee they became.
      expect((await readSuggestions(pool, a.budgetId))?.category_suggestions).toMatchObject([
        { name: 'Amazon', payee_names: ['Amazon'], category_confidence: 0.96 },
      ]);
      await storeSuggestions(pool, a.budgetId, categories, visible);
      const remaining=await waitingGroups(pool,a.budgetId);
      expect(remaining.map((x)=>x.name).sort()).toEqual(['Amazon','Coffee','Ice cream']);
      expect(remaining.find((g)=>g.name==='Amazon')).toMatchObject({count:aliases.length,source:'jev'});
      await undoGroup(pool,a.budgetId,run);
      expect((await readSuggestions(pool, a.budgetId))?.category_suggestions.map((s) => s.name)).toEqual(['Coffee']);
      expect((await waitingGroups(pool,a.budgetId)).every((g)=>g.source==='auto')).toBe(true);
    } finally {
      configureSecretBox(null);
    }
  });
  test('visible category suggestions are only available to the budget owner',async()=>{
    const input = {budget_id:a.budgetId,action:'suggest_categories',selections:[{name:'Foo',rules:[{match_type:'is',condition:'Foo'}]}]};
    expect((await call(memberUser(),'POST','/categorize/groups/submit',input)).status).toBe(403);
    expect((await call(strangerUser(),'POST','/categorize/groups/submit',input)).status).toBe(404);
  });

  test('whole aliases merge and undo restores the original identity', async()=>{
    const {applyGroup,groupPreview,undoGroup}=await import('./group-store');
    const payeeId=await newPayee('Uber Trip');
    const id=await txn({payeeId,importPayeeName:'Uber Trip'});
    const draft={budget_id:a.budgetId,name:'Uber',rules:[{match_type:'is' as const,condition:'Uber Trip',weight:2}],include_categorized:false};
    const {revision}=await groupPreview(pool,draft);
    const run=newId();
    await applyGroup(pool,run,{...draft,revision,category_id:a.food});
    const deleted=async()=> (await pool.query('select deleted from payees where id=$1',[payeeId])).rows[0].deleted;
    expect(await deleted()).toBe(true);
    await undoGroup(pool,a.budgetId,run);
    expect(await deleted()).toBe(false);
    expect((await pool.query('select payee_id from transactions where id=$1',[id])).rows[0].payee_id).toBe(payeeId);
  });

  test('global weighted preview, opt-in overwrite, stale revision and idempotent apply',async()=>{
    const {applyGroup}=await import('./group-store');
    const payeeId=await newPayee('Uber');
    const fresh=await txn({payeeId,importPayeeName:'UBER EATS'});
    const done=await txn({payeeId,importPayeeName:'UBER EATS',date:'2025-01-01',categoryId:a.dining});
    const ride=await txn({payeeId,importPayeeName:'UBER TRIP'});
    const draft={budget_id:a.budgetId,name:'Uber Eats',rules:[{match_type:'contains' as const,condition:'EATS',weight:20}],include_categorized:false};
    async function preview(include:boolean){
      const res=await call(ownerUser(),'POST','/categorize/groups/preview',{...draft,include_categorized:include});
      const data=await res.json() as {rows:{id:string}[];revision:string;excluded:number};
      expect(res.status).toBe(200);
      return data;
    }
    const off=await preview(false);
    expect(off.rows.map(r=>r.id)).toEqual([fresh]);
    expect(off.excluded).toBe(1);
    const on=await preview(true);
    expect(on.rows.map(r=>r.id)).toEqual([fresh,done]);
    const apply={...draft,category_id:a.food,revision:off.revision};
    const runId=newId();
    expect(await applyGroup(pool,runId,apply)).toBe(1);
    expect(await applyGroup(pool,runId,apply)).toBe(1);
    await expect(applyGroup(pool,newId(),{...apply,include_categorized:true,revision:on.revision})).rejects.toThrow('Preview changed');
    const refreshed=await preview(true);
    const second=newId();
    expect(await applyGroup(pool,second,{...apply,revision:refreshed.revision,include_categorized:true})).toBe(2);
    const undo=await call(ownerUser(),'POST','/categorize/groups/undo',{budget_id:a.budgetId,run_id:second});
    expect(undo.status).toBe(200);
    const result=await pool.query('select id,category_id from transactions where budget_id=$1',[a.budgetId]);
    expect(Object.fromEntries(result.rows.map(r=>[r.id,r.category_id]))).toEqual({[fresh]:a.food,[done]:a.dining,[ride]:null});
  });
});
