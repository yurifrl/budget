import { readFileSync } from 'fs';
import { join } from 'path';

import { describe, it, expect } from 'bun:test';
import type { PoolClient } from 'pg';

import { pool } from './db';

// Roles are created inside the test's transaction, which needs a role that may
// create them (the throwaway test database's superuser; CI's too).
let canCreateRoles = true;
try {
  const { rows } = await pool.query<{ ok: boolean }>(
    'select rolsuper or rolcreaterole as ok from pg_roles where rolname = current_user',
  );
  canCreateRoles = rows[0]?.ok === true;
} catch {
  canCreateRoles = false;
}

const SQL_0136 = readFileSync(
  join(import.meta.dir, '..', '..', 'db', 'migrations', '0136_shared_auth_tables_owner.sql'),
  'utf8',
);

const SHARED = ['auth_login_throttle', 'feature_overrides', 'user_passwords'];

const owners = async (client: PoolClient): Promise<Record<string, string>> => {
  const { rows } = await client.query<{ tablename: string; tableowner: string }>(
    "select tablename, tableowner from pg_tables where schemaname = 'public' and tablename = any($1)",
    [SHARED],
  );
  return Object.fromEntries(rows.map((r) => [r.tablename, r.tableowner]));
};

// Regression for food-tracker's sign-in on the shared production database:
// `budget_app` created the sign-in tables, so `food_tracker_app` (like it, a
// member of `syscd`, the owner of public.users) got "permission denied for
// table user_passwords". The production role layout is rebuilt inside one
// transaction (rolled back, roles included) and 0136 runs as the app role.
describe.skipIf(!canCreateRoles)('migration 0136 on the shared-database role layout', () => {
  /** Runs `body` with public.users owned by `owner` and two member app roles, `app` and `other`. */
  const withRoles = async (
    body: (client: PoolClient, roles: { owner: string; app: string; other: string }) => Promise<void>,
  ): Promise<void> => {
    const suffix = crypto.randomUUID().replaceAll('-', '').slice(0, 12);
    const roles = { owner: `t0136_owner_${suffix}`, app: `t0136_app_${suffix}`, other: `t0136_other_${suffix}` };
    const client = await pool.connect();
    try {
      await client.query('begin');
      await client.query(`
        create role ${roles.owner};
        create role ${roles.app} in role ${roles.owner};
        create role ${roles.other} in role ${roles.owner};
        grant usage, create on schema public to ${roles.owner};
        alter table public.users owner to ${roles.owner};
      `);
      await body(client, roles);
    } finally {
      await client.query('rollback').catch(() => undefined);
      client.release();
    }
  };

  it('hands the tables the app role owns to the owner of public.users, and the other app can then read them', async () => {
    await withRoles(async (client, { owner, app, other }) => {
      for (const t of SHARED) await client.query(`alter table public.${t} owner to ${app}`);

      // Before: the other app is locked out, as food-tracker was.
      await client.query(`set local role ${other}`);
      await client.query('savepoint locked_out');
      await expect(client.query('select 1 from public.user_passwords')).rejects.toThrow(/permission denied/);
      await client.query('rollback to savepoint locked_out');

      await client.query(`set local role ${app}`);
      await client.query(SQL_0136);
      await client.query('reset role');
      expect(await owners(client)).toEqual(Object.fromEntries(SHARED.map((t) => [t, owner])));

      await client.query(`set local role ${other}`);
      for (const t of SHARED) await client.query(`select 1 from public.${t}`);
      // The app that created them keeps full use of them, and a re-run changes nothing.
      await client.query(`set local role ${app}`);
      for (const t of SHARED) await client.query(`select 1 from public.${t}`);
      await client.query(SQL_0136);
      await client.query('reset role');
      expect(await owners(client)).toEqual(Object.fromEntries(SHARED.map((t) => [t, owner])));
    });
  });

  it('leaves a table another role owns alone instead of failing the boot', async () => {
    await withRoles(async (client, { owner, app, other }) => {
      await client.query(`alter table public.user_passwords owner to ${other}`);
      await client.query(`alter table public.auth_login_throttle owner to ${app}`);
      await client.query(`alter table public.feature_overrides owner to ${owner}`);

      await client.query(`set local role ${app}`);
      await client.query(SQL_0136);
      await client.query('reset role');

      expect(await owners(client)).toEqual({
        auth_login_throttle: owner,
        feature_overrides: owner,
        user_passwords: other,
      });
    });
  });
});
