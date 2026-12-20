/**
 * Tests for server/budget/ownership.ts + server/budget/routes/budgets.ts — Phase 2
 * ownership semantics (USER-03/04/05): owner-or-member scoping with 404
 * (never 403) for cross-owner access, no admin bypass, and the service lane.
 *
 * Route exercised IN-PROCESS via app.request() with a stubbed identity —
 * production runs behind requireUser, which guarantees the identity. The
 * guard is stateless (never writes).
 */

import { afterAll, describe, expect, test } from 'bun:test';
import type { Pool } from 'pg';
import { z } from '@shared/zod';

import type { IdentityUser } from '../user';
import { authConfig, configureAuth } from '../user';
import { newId } from '@shared/id';

const budgetListSchema = z.array(z.object({ id: z.string(), name: z.string() }));
const errorBodySchema = z.object({ error: z.string() });
const createdAccountSchema = z.object({ id: z.string() });

let pool: Pool | null = null;
let dbReady = false;

const accountsApp = (await import('./routes/accounts')).default;
const budgetsApp = (await import('./routes/budgets')).default;

const { Hono } = await import('hono');
const { httpOnError } = await import('../core/validate');

const app = new Hono();
app.onError(httpOnError);

/** Mutable stub identity — each test swaps the user before issuing a request. */
let currentUser: IdentityUser | undefined;
let hasPrincipal = false;
/** Extra principal claims (grantId/scope) — set to mimic an OAuth access token. */
let principalExtra: { scope?: string; grantId?: string } = {};
/** Principal email is kept separate so the 401 test can have a principal
 * but no resolved user without dereferencing undefined. */
let principalEmail = 'stub@ownership.test';

function mount(child: InstanceType<typeof Hono>) {
  const wrapper = new Hono();
  wrapper.onError(httpOnError);
  wrapper.use('*', (c, next) => {
    c.set('user', currentUser);
    c.set('principal', hasPrincipal ? { email: principalEmail, ...principalExtra } : undefined);
    return next();
  });
  wrapper.route('/', child);
  return wrapper;
}

const accounts = mount(accountsApp);
const budgets = mount(budgetsApp);

const owner = {
  id: newId(),
  email: 'own-owner@ownership.test',
  googleSub: null,
} as const;
const intruder = {
  id: newId(),
  email: 'own-intruder@ownership.test',
  googleSub: null,
} as const;
const admin = {
  id: newId(),
  email: 'own-admin@ownership.test',
  googleSub: null,
} as const;

const member = {
  id: newId(),
  email: 'own-member@ownership.test',
  googleSub: null,
} as const;

const ownedBudget = newId();
const intrudersBudget = newId();

async function insertUser(id: string, email: string, role: 'user' | 'admin') {
  await pool!.query(
    `INSERT INTO public.users (id, google_sub, email, role, status)
     VALUES ($1, null, $2, $3, 'active')`,
    [id, email, role],
  );
}

async function insertBudget(id: string, name: string, ownerId: string) {
  await pool!.query(
    'INSERT INTO budgets (id, name, owner_user_id) VALUES ($1, $2, $3)',
    [id, name, ownerId],
  );
}

// Top-level (not beforeAll): describe.skipIf must observe dbReady at
// collection time, before any hook runs.
try {
  pool = (await import('../core/db')).pool;
  await (await import('../core/migrate')).runMigrations();
  dbReady = true;

  // Self-heal stale rows from a previously crashed run (ids are per-run
  // random; emails and budget names are the stable keys).
  await cleanFixtures();

  await insertUser(owner.id, owner.email, 'user');
  await insertUser(intruder.id, intruder.email, 'user');
  await insertUser(admin.id, admin.email, 'admin');
  await insertUser(member.id, member.email, 'user');

  await insertBudget(ownedBudget, 'ownership-owned', owner.id);
  await insertBudget(intrudersBudget, 'ownership-intruders', intruder.id);
} catch (err) {
  console.error('[ownership.test] DB setup failed:', err instanceof Error ? err.message : err);
  dbReady = false;
}

/** Deletes every fixture row (by stable email/name keys), oldest refs first. */
async function cleanFixtures() {
  await pool!.query(
    `DELETE FROM budgets b USING public.users u
      WHERE b.owner_user_id = u.id AND u.email = ANY($1)`,
    [[owner.email, intruder.email, admin.email, member.email]],
  );
  await pool!.query(`DELETE FROM budgets WHERE name LIKE 'ownership-%'`);
  await pool!.query('DELETE FROM public.users WHERE email = ANY($1)', [
    [owner.email, intruder.email, admin.email],
  ]);
}

afterAll(async () => {
  if (!dbReady || !pool) return;
  await cleanFixtures();
});

describe.skipIf(!dbReady)('budget route ownership (Phase 2, USER-04/05)', () => {

  test('owner reads own budget; cross-owner read is 404, not 403', async () => {
    currentUser = { ...owner, role: 'user', status: 'active' };
    hasPrincipal = true;

    const own = await accounts.request(`/?budget_id=${ownedBudget}`);
    expect(own.status).toBe(200);
    expect(Array.isArray(await own.json())).toBe(true);

    const foreign = await accounts.request(`/?budget_id=${intrudersBudget}`);
    expect(foreign.status).toBe(404);
    expect(errorBodySchema.parse(await foreign.json()).error).toBe('not found');
  });

  test('cross-owner write is 404; write ownership comes from the identity, never the body', async () => {
    currentUser = { ...owner, role: 'user', status: 'active' };
    hasPrincipal = true;

    const res = await accounts.request('/', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        budget_id: intrudersBudget,
        name: 'Smuggled Account',
        type: 'checking',
        on_budget: true,
        balance: 0,
      }),
    });
    expect(res.status).toBe(404);

    const none = await pool!.query(
      "SELECT 1 FROM accounts WHERE name = 'Smuggled Account'",
    );
    expect(none.rowCount).toBe(0);
  });

  test('guard authorizes every budget_id carried: query=mine + body=foreign is 404 (no cross-tenant write)', async () => {
    currentUser = { ...owner, role: 'user', status: 'active' };
    hasPrincipal = true;

    const res = await accounts.request(`/?budget_id=${ownedBudget}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        budget_id: intrudersBudget,
        name: 'Split Id Account',
        type: 'checking',
        on_budget: true,
        balance: 0,
      }),
    });
    expect(res.status).toBe(404);
    expect(errorBodySchema.parse(await res.json()).error).toBe('not found');
    const none = await pool!.query("SELECT 1 FROM accounts WHERE name = 'Split Id Account'");
    expect(none.rowCount).toBe(0);

    // Same id in both places stays fine.
    const ok = await accounts.request(`/?budget_id=${ownedBudget}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ budget_id: ownedBudget, name: 'Same Id Account', type: 'checking', on_budget: true, balance: 0 }),
    });
    expect(ok.status).toBe(201);
    await pool!.query('DELETE FROM accounts WHERE id = $1', [createdAccountSchema.parse(await ok.json()).id]);
  });

  test('the admin role is no pass into a budget: 404 on read and write, like anyone else', async () => {
    currentUser = { ...admin, role: 'admin', status: 'active' };
    hasPrincipal = true;

    const read = await accounts.request(`/?budget_id=${intrudersBudget}`);
    expect(read.status).toBe(404);

    const write = await accounts.request('/', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        budget_id: intrudersBudget,
        name: 'Admin Bypass Account',
        type: 'checking',
        on_budget: true,
        balance: 0,
      }),
    });
    expect(write.status).toBe(404);
    expect((await pool!.query("SELECT 1 FROM accounts WHERE name = 'Admin Bypass Account'")).rowCount).toBe(0);

    // Owner-only actions are closed to it too.
    for (const [method, path, body] of [
      ['PATCH', `/${intrudersBudget}`, { name: 'pwned' }],
      ['POST', `/${intrudersBudget}/archive`, undefined],
      ['DELETE', `/${intrudersBudget}`, undefined],
      ['POST', '/fresh-start', { budget_id: intrudersBudget }],
    ] as const) {
      const res = await budgets.request(path, {
        method,
        headers: { 'content-type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
      });
      expect(res.status, `${method} ${path}`).toBe(404);
    }
    const row = await pool!.query<{ name: string; archived_at: string | null }>('SELECT name, archived_at FROM budgets WHERE id = $1', [intrudersBudget]);
    expect(row.rows[0].archived_at).toBeNull();
    expect(row.rows[0].name).not.toBe('pwned');
  });

  test('service lane (no session principal) sees only budgets it is on', async () => {
    currentUser = { id: newId(), email: 'svc-budget-mcp@syscd.local', googleSub: 'svc:budget-mcp', role: 'user', status: 'active' };
    hasPrincipal = false;

    const res = await budgets.request('/', { method: 'GET' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([]);
  });

  test.each(['read', 'read write'])('OAuth access token (scope "%s") sees only owned budgets', async (scope) => {
    currentUser = { ...owner, role: 'user', status: 'active' };
    hasPrincipal = true;
    principalExtra = { scope, grantId: newId() };
    try {
      const res = await budgets.request('/', { method: 'GET' });
      expect(res.status).toBe(200);
      const list = budgetListSchema.parse(await res.json());
      expect(list.some((b) => b.id === ownedBudget)).toBe(true);
      expect(list.some((b) => b.id === intrudersBudget)).toBe(false);
    } finally {
      principalExtra = {};
    }
  });

  test('missing identity is 401', async () => {
    currentUser = undefined as unknown as IdentityUser;
    hasPrincipal = true;
    const res = await accounts.request(`/?budget_id=${ownedBudget}`);
    expect(res.status).toBe(401);
  });

  describe('budget members (sharing)', () => {
    const memberUser = { ...member, role: 'user' as const, status: 'active' as const };
    const freshStart = () =>
      budgets.request('/fresh-start', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ budget_id: ownedBudget }),
      });

    test('a member reads and writes the shared budget; removal revokes access', async () => {
      await pool!.query(
        'INSERT INTO public.budget_members (budget_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
        [ownedBudget, member.id],
      );
      currentUser = memberUser;
      hasPrincipal = true;

      expect((await accounts.request(`/?budget_id=${ownedBudget}`)).status).toBe(200);
      const list = budgetListSchema.parse(await (await budgets.request('/')).json());
      expect(list.some((b) => b.id === ownedBudget)).toBe(true);
      expect(list.some((b) => b.id === intrudersBudget)).toBe(false);

      await pool!.query('DELETE FROM public.budget_members WHERE budget_id = $1 AND user_id = $2', [
        ownedBudget,
        member.id,
      ]);
      expect((await accounts.request(`/?budget_id=${ownedBudget}`)).status).toBe(404);
    });

    test('a non-member of someone else\'s budget gets 404 even when a member elsewhere', async () => {
      await pool!.query(
        'INSERT INTO public.budget_members (budget_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
        [ownedBudget, member.id],
      );
      currentUser = memberUser;
      hasPrincipal = true;
      expect((await accounts.request(`/?budget_id=${intrudersBudget}`)).status).toBe(404);
    });

    test('a member cannot fresh-start, rename, archive or delete the budget', async () => {
      await pool!.query(
        'INSERT INTO public.budget_members (budget_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
        [ownedBudget, member.id],
      );
      currentUser = memberUser;
      hasPrincipal = true;

      expect((await freshStart()).status).toBe(404);
      const json = { 'content-type': 'application/json' };
      expect(
        (await budgets.request(`/${ownedBudget}`, { method: 'PATCH', headers: json, body: JSON.stringify({ name: 'x' }) })).status,
      ).toBe(404);
      expect((await budgets.request(`/${ownedBudget}/archive`, { method: 'POST' })).status).toBe(404);
      expect((await budgets.request(`/${ownedBudget}`, { method: 'DELETE' })).status).toBe(404);
      const still = await pool!.query('SELECT archived_at FROM budgets WHERE id = $1 AND name = $2', [ownedBudget, 'ownership-owned']);
      expect(still.rows[0]?.archived_at).toBeNull();
    });

    test('fresh-start carries the member set to the replacement budget', async () => {
      currentUser = { ...owner, role: 'user', status: 'active' };
      hasPrincipal = true;
      const res = await freshStart();
      expect(res.status).toBe(200);
      const { created } = z.object({ created: z.object({ id: z.string() }) }).parse(await res.json());
      const members = await pool!.query<{ user_id: string }>(
        'SELECT user_id FROM public.budget_members WHERE budget_id = $1',
        [created.id],
      );
      expect(members.rows.map((r) => r.user_id).sort()).toEqual([owner.id, member.id].sort());
      await pool!.query('DELETE FROM budgets WHERE id = $1', [created.id]);
    });
  });
});
