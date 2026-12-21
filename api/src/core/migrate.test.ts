import { readdirSync } from 'fs';
import { join } from 'path';

import { describe, it, expect } from 'bun:test';
import pg from 'pg';

import { ID_RE } from '@shared/id';
import { pool } from './db';
import { runMigrations } from './migrate';

const MIGRATIONS_DIR = join(import.meta.dir, '..', '..', 'db', 'migrations');
const migrationFiles = (): string[] => readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
/** The same server as `url`, database `name`. */
const databaseUrl = (url: string, name: string): string => {
  const u = new URL(url);
  u.pathname = `/${name}`;
  return u.toString();
};

let reachable = true;
try {
  await pool.query('select 1');
} catch {
  reachable = false;
}

describe('migration files', () => {
  it('start at the 0001 baseline and are numbered NNNN_name.sql, each number once', () => {
    const files = migrationFiles();
    expect(files[0]).toBe('0001_baseline.sql');
    for (const f of files) expect(f).toMatch(/^\d{4}_[a-z0-9_]+\.sql$/);
    const numbers = files.map((f) => f.slice(0, 4));
    expect(new Set(numbers).size).toBe(numbers.length);
  });
});

/** A brand-new database on the preload's server, migrated by `fn`, dropped afterwards. */
async function withFreshDatabase(fn: (db: pg.Pool) => Promise<void>): Promise<void> {
  const base = process.env.DATABASE_URL ?? '';
  // Only on the preload's throwaway server/database (never a dev DB).
  expect(process.env.BUDGET_TEST_DB_ISOLATED).toBe('1');
  const name = `budgetnew_test_mig_${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
  const maintenance = new pg.Client({ connectionString: databaseUrl(base, 'postgres') });
  await maintenance.connect();
  await maintenance.query(`create database ${name}`);
  const fresh = new pg.Pool({ connectionString: databaseUrl(base, name) });
  // The forced drop below can reach a socket the pool has not finished closing; that
  // "terminating connection" is expected here and must not fail the test in flight.
  fresh.on('error', () => undefined);
  try {
    await fn(fresh);
  } finally {
    await fresh.end();
    await maintenance.query(`drop database if exists ${name} with (force)`);
    await maintenance.end();
  }
}

const tracked = async (db: pg.Pool): Promise<string[]> =>
  (await db.query<{ filename: string }>('select filename from schema_migrations order by filename')).rows.map((r) => r.filename);

describe.skipIf(!reachable)('runMigrations', () => {
  it('migrates an empty database to the whole schema, records every file, and a rerun changes nothing', async () => {
    await withFreshDatabase(async (db) => {
      await runMigrations(db);
      expect(await tracked(db)).toEqual(migrationFiles());
      const t = await db.query("select to_regclass('public.transactions') as x, to_regclass('jobs.job_runs') as j");
      expect(t.rows[0]).toEqual({ x: 'transactions', j: 'jobs.job_runs' });

      await runMigrations(db);
      expect(await tracked(db)).toEqual(migrationFiles());
    });
  });

  it('every id column is text that only takes a short id, every primary key defaults to a fresh one; no uuid column is left', async () => {
    await withFreshDatabase(async (db) => {
      await runMigrations(db);
      const uuidColumns = await db.query(
        "select table_name, column_name from information_schema.columns where data_type = 'uuid' and table_schema in ('public', 'jobs')",
      );
      expect(uuidColumns.rows).toEqual([]);

      // Every column a foreign key points at an `id`, and every `id` itself, carries the is_short_id CHECK.
      const unchecked = await db.query<{ tbl: string; col: string }>(
        `with id_cols as (
           select c.table_schema, c.table_name, c.column_name
             from information_schema.columns c
             join information_schema.tables t on t.table_schema = c.table_schema and t.table_name = c.table_name and t.table_type = 'BASE TABLE'
            where c.table_schema in ('public', 'jobs') and c.column_name = 'id' and c.table_name <> 'job_logs'
           union
           select kcu.table_schema, kcu.table_name, kcu.column_name
             from information_schema.referential_constraints rc
             join information_schema.key_column_usage kcu on kcu.constraint_name = rc.constraint_name and kcu.constraint_schema = rc.constraint_schema
             join information_schema.constraint_column_usage ccu on ccu.constraint_name = rc.unique_constraint_name and ccu.constraint_schema = rc.unique_constraint_schema
            where ccu.column_name = 'id' and ccu.table_name <> 'job_logs'
         )
         select i.table_name as tbl, i.column_name as col from id_cols i
          where not exists (
            select 1 from pg_constraint k
             where k.contype = 'c' and k.conrelid = (quote_ident(i.table_schema) || '.' || quote_ident(i.table_name))::regclass
               and pg_get_constraintdef(k.oid) = 'CHECK (is_short_id(' || i.column_name || '))')`,
      );
      expect(unchecked.rows).toEqual([]);
      const defaults = await db.query<{ table_name: string; column_default: string | null }>(
        `select c.table_name, c.column_default from information_schema.columns c
           join information_schema.tables t on t.table_schema = c.table_schema and t.table_name = c.table_name and t.table_type = 'BASE TABLE'
          where c.table_schema in ('public', 'jobs') and c.column_name = 'id' and c.table_name <> 'job_logs'`,
      );
      expect(defaults.rows.length).toBeGreaterThan(20);
      expect(defaults.rows.filter((r) => r.column_default !== 'gen_short_id()')).toEqual([]);

      const made = await db.query<{ id: string }>('select public.gen_short_id() as id from generate_series(1, 500)');
      for (const { id } of made.rows) expect(id).toMatch(ID_RE);
      expect(new Set(made.rows.map((r) => r.id)).size).toBe(500);
      const user = await db.query<{ id: string }>("insert into public.users (email) values ('fresh@migrate.test') returning id");
      expect(user.rows[0].id).toMatch(ID_RE);
      const { rows } = await db.query<{ id: string }>('insert into public.budgets (name, owner_user_id) values ($1, $2) returning id', ['Fresh', user.rows[0].id]);
      expect(rows[0].id).toMatch(ID_RE);
      await expect(
        db.query("insert into public.budgets (id, name, owner_user_id) values ('not-an-id', 'Bad', $1)", [user.rows[0].id]),
      ).rejects.toThrow(/budgets_id_short_id/);
      // Every budget has an owner.
      await expect(db.query("insert into public.budgets (name) values ('Ownerless')")).rejects.toThrow(/owner_user_id/);
    });
  });

  it('a file is never run twice: with its tracking row gone, re-running the baseline fails loudly instead of half-applying', async () => {
    await withFreshDatabase(async (db) => {
      await runMigrations(db);
      await db.query("delete from schema_migrations where filename = '0001_baseline.sql'");
      // The baseline is not idempotent: re-running it on a migrated database must fail loudly, never half-apply.
      await expect(runMigrations(db)).rejects.toThrow(/migration 0001_baseline\.sql failed/);
    });
  });

  it('a non-superuser that owns the empty database migrates it: the baseline installs pgcrypto itself', async () => {
    const base = process.env.DATABASE_URL ?? '';
    expect(process.env.BUDGET_TEST_DB_ISOLATED).toBe('1');
    const suffix = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
    const role = `budgetnew_test_owner_${suffix}`;
    const name = `budgetnew_test_mig_${suffix}`;
    const password = `pw-${suffix}`;
    const maintenance = new pg.Client({ connectionString: databaseUrl(base, 'postgres') });
    await maintenance.connect();
    // Like the prod database: owned by the app's own login role, no superuser, no extension installed beforehand.
    await maintenance.query(`create role ${role} login nosuperuser nocreatedb nocreaterole password '${password}'`);
    await maintenance.query(`create database ${name} owner ${role}`);
    const url = new URL(databaseUrl(base, name));
    url.username = role;
    url.password = password;
    const owned = new pg.Pool({ connectionString: url.toString() });
    try {
      const who = await owned.query<{ super: boolean }>('select rolsuper as super from pg_roles where rolname = current_user');
      expect(who.rows[0].super).toBe(false);
      await runMigrations(owned);
      expect(await tracked(owned)).toEqual(migrationFiles());
      const ext = await owned.query("select 1 from pg_extension where extname = 'pgcrypto'");
      expect(ext.rowCount).toBe(1);
      const made = await owned.query<{ id: string }>('select public.gen_short_id() as id');
      expect(made.rows[0].id).toMatch(ID_RE);
    } finally {
      await owned.end();
      await maintenance.query(`drop database if exists ${name} with (force)`);
      await maintenance.query(`drop role if exists ${role}`);
      await maintenance.end();
    }
  });

  it('concurrent runners both resolve and each migration is recorded once', async () => {
    await withFreshDatabase(async (db) => {
      await Promise.all([runMigrations(db), runMigrations(db)]);
      expect(await tracked(db)).toEqual(migrationFiles());
    });
  });
});
