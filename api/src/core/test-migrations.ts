/** For tests of the migrations: databases of their own on the test server. */
import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';

import pg from 'pg';

const MIGRATIONS_DIR = join(import.meta.dir, '..', '..', 'db', 'migrations');
export const migrationFiles = (): string[] => readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
export const migrationSql = (file: string): string => readFileSync(join(MIGRATIONS_DIR, file), 'utf8');

/** The same server as `url`, database `name`. */
export const databaseUrl = (url: string, name: string): string => {
  const u = new URL(url);
  u.pathname = `/${name}`;
  return u.toString();
};

/** A brand-new database on the preload's server, migrated by `fn`, dropped afterwards. */
export async function withFreshDatabase(fn: (db: pg.Pool) => Promise<void>): Promise<void> {
  const base = process.env.DATABASE_URL ?? '';
  // Only on the preload's throwaway server/database (never a dev DB).
  if (process.env.BUDGET_TEST_DB_ISOLATED !== '1') throw new Error('not the isolated test database');
  const name = `budgetnew_test_mig_${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
  const maintenance = new pg.Client({ connectionString: databaseUrl(base, 'postgres') });
  await maintenance.connect();
  await maintenance.query(`create database ${name}`);
  // Named like the app's own pool (db.ts).
  const fresh = new pg.Pool({ connectionString: databaseUrl(base, name), application_name: 'budget' });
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

/** Applies and records every migration before `file`, as the runner does. */
export async function migrateUpTo(db: pg.Pool, file: string): Promise<void> {
  await db.query('create table schema_migrations (filename text primary key, applied_at timestamptz not null default now())');
  for (const earlier of migrationFiles().filter((f) => f < file)) {
    await db.query(migrationSql(earlier));
    await db.query('insert into schema_migrations (filename) values ($1)', [earlier]);
  }
}
