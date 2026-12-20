import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';

import type { Pool } from 'pg';

import { pool, withTransaction } from './db';

const MIGRATIONS_DIR = join(import.meta.dir, '..', '..', 'db', 'migrations');

/** Serializes concurrent runners (two API pods booting together). */
const MIGRATE_LOCK_KEY = 7_204_001;

function migrationFiles(): string[] {
  return readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.sql'))
    .sort();
}

/**
 * Apply any db/migrations/*.sql not yet recorded in schema_migrations, in
 * filename order, each in its own transaction with its tracking row. A file
 * runs exactly once per database, so a migration need not be idempotent.
 * Safe to call on every boot. `db` is the process pool; tests pass another to
 * migrate a database of their own.
 */
export async function runMigrations(db: Pool = pool): Promise<void> {
  // Session-level advisory lock on a dedicated connection: a second runner
  // blocks here until the first finishes, then sees its tracking rows.
  const lock = await db.connect();
  try {
    await lock.query('select pg_advisory_lock($1)', [MIGRATE_LOCK_KEY]);
    await applyMigrations(db);
  } finally {
    await lock.query('select pg_advisory_unlock($1)', [MIGRATE_LOCK_KEY]).catch(() => undefined);
    lock.release();
  }
}

async function applyMigrations(db: Pool): Promise<void> {
  await db.query(
    'create table if not exists schema_migrations (filename text primary key, applied_at timestamptz not null default now())',
  );
  const { rows } = await db.query<{ filename: string }>('select filename from schema_migrations');
  const applied = new Set(rows.map((r) => r.filename));

  for (const file of migrationFiles()) {
    if (applied.has(file)) continue;
    const sql = readFileSync(join(MIGRATIONS_DIR, file), 'utf8');
    try {
      await withTransaction(db, async (client) => {
        await client.query(sql);
        await client.query('insert into schema_migrations (filename) values ($1)', [file]);
      });
      console.log(`migrated ${file}`);
    } catch (err) {
      throw new Error(`migration ${file} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
