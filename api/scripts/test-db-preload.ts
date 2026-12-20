/**
 * Bun test preload: point DATABASE_URL at the throwaway per-checkout `budgetnew_test[_hash]`
 * database so DB-backed tests never pollute the dev database.
 *
 * Bootstrap: apply db/migrations/*.sql in filename order (schema_migrations-
 * tracked, like migrate.ts), then db/seed/seed.sql.
 *
 * Then it hands the database to src/core/db via configureDb() — core reads
 * no env itself; this preload is the test suite's entrypoint. On any failure
 * the original DATABASE_URL is restored and, if one was set, configured
 * instead — the regular tests then hit the dev DB or skip, exactly as before
 * this preload existed. With no database configured at all, pool use throws
 * and the DB-backed suites skip (or fail under BUDGET_REQUIRE_TEST_DB=1).
 */
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';

const DEV_DATABASE_URL = process.env.DATABASE_URL ?? '';

/**
 * One throwaway DB per checkout, so parallel worktrees/agents sharing the dev
 * Postgres (:5432) never drop each other's DB mid-run:
 *   - BUDGET_TEST_DB=<name>        explicit override (letters/digits/_ only)
 *   - linked git worktree         budgetnew_test_<8-char sha1 of the repo root>
 *   - main checkout / CI          budgetnew_test
 * Stale ones: psql -h localhost -U postgres -Atc "select datname from
 * pg_database where datname like 'budgetnew_test_%'" (drop what you own).
 */
function testDbName(): string {
  const override = process.env.BUDGET_TEST_DB;
  if (override) {
    // Only ever drop databases this repo owns: the shared Postgres also holds
    // syscd's `budget` / `budget_test*` databases.
    if (!/^budgetnew_test[a-z0-9_]{0,48}$/.test(override)) {
      throw new Error(`[test-db] invalid BUDGET_TEST_DB "${override}" (must match budgetnew_test[a-z0-9_]*)`);
    }
    return override;
  }
  // Repo root (api/ sits one level below it).
  const root = join(import.meta.dir, '..', '..');
  // A linked worktree has a `.git` *file*; the main checkout has a directory.
  const linked = statSync(join(root, '.git'), { throwIfNoEntry: false })?.isFile() ?? false;
  if (!linked) return 'budgetnew_test';
  return `budgetnew_test_${createHash('sha1').update(root).digest('hex').slice(0, 8)}`;
}

const TEST_DB = testDbName();
/** Override to point at a private Postgres (e.g. a worktree's own container on another port). */
const PG_BASE = process.env.BUDGET_TEST_PG_BASE ?? 'postgres://postgres:postgres@localhost:5432';
const TEST_DATABASE_URL = `${PG_BASE}/${TEST_DB}`;
const MAINTENANCE_URL = `${PG_BASE}/postgres`;

/**
 * CI sets BUDGET_REQUIRE_TEST_DB=1 so an unavailable test database fails the
 * run instead of silently skipping every DB-backed suite. Unset locally.
 */
const REQUIRED = process.env.BUDGET_REQUIRE_TEST_DB === '1';

function fatalIfRequired(reason: string): void {
  if (REQUIRED) throw new Error(`[test-db] BUDGET_REQUIRE_TEST_DB=1 but ${reason}`);
}

function isolationAvailable(): boolean {
  return DEV_DATABASE_URL !== TEST_DATABASE_URL;
}

/** Recreates the throwaway DB so every run starts from a clean slate. */
async function recreateTestDb(): Promise<void> {
  if (!TEST_DB.startsWith('budgetnew_test')) throw new Error(`[test-db] refusing to drop ${TEST_DB}`);
  const client = new pg.Client({ connectionString: MAINTENANCE_URL });
  await client.connect();
  try {
    await client.query(`drop database if exists ${TEST_DB} with (force)`);
    await client.query(`create database ${TEST_DB}`);
  } finally {
    await client.end().catch(() => undefined);
  }
}

async function reachable(client: pg.Client): Promise<boolean> {
  try {
    await client.query('select 1');
    return true;
  } catch {
    return false;
  }
}

/** Every migration in filename order, each with its tracking row, then the dev seed; one transaction per file. */
async function bootstrap(client: pg.Client, migrationsDir: string, seedDir: string): Promise<void> {
  await client.query('create table schema_migrations (filename text primary key, applied_at timestamptz not null default now())');
  const files = readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort();
  for (const file of files) {
    await client.query('begin');
    try {
      await client.query(readFileSync(join(migrationsDir, file), 'utf8'));
      await client.query('insert into schema_migrations (filename) values ($1)', [file]);
      await client.query('commit');
    } catch (err) {
      await client.query('rollback');
      throw err;
    }
  }
  await client.query(readFileSync(join(seedDir, 'seed.sql'), 'utf8'));
}

export async function setup(): Promise<void> {
  if (!isolationAvailable()) {
    fatalIfRequired(`DATABASE_URL already points at ${TEST_DB}; isolation unavailable`);
    await configurePool(DEV_DATABASE_URL);
    return;
  }

  const seedDir = join(import.meta.dir, '..', 'db', 'seed');
  const migrationsDir = join(import.meta.dir, '..', 'db', 'migrations');
  let lastError: unknown;
  for (const _attempt of [0]) {
    try {
      await recreateTestDb();
      const client = new pg.Client({ connectionString: TEST_DATABASE_URL });
      try {
        await client.connect();
        if (await reachable(client)) {
          await bootstrap(client, migrationsDir, seedDir);
          process.env.DATABASE_URL = TEST_DATABASE_URL;
          // Suites that full-table-wipe (user/) must never run against a
          // shared dev DB; they gate on this marker and skip when absent.
          process.env.BUDGET_TEST_DB_ISOLATED = '1';
          await configurePool(TEST_DATABASE_URL);
          return;
        }
        // Unreachable test DB → keep dev env; DB-backed tests skip as before.
        fatalIfRequired('the test database is unreachable');
        await configurePool(DEV_DATABASE_URL);
        return;
      } finally {
        await client.end().catch(() => undefined);
      }
    } catch (err) {
      lastError = err;
    }
  }

  console.warn(
    `[test-db] isolation unavailable (${lastError instanceof Error ? lastError.message : String(lastError)}); DB-backed tests will skip`,
  );
  fatalIfRequired(`isolation failed: ${lastError instanceof Error ? lastError.message : String(lastError)}`);
  process.env.DATABASE_URL = DEV_DATABASE_URL;
  await configurePool(DEV_DATABASE_URL);
}

/** Hand the database to src/core/db (the only import from src/). No URL: leave it unconfigured. */
async function configurePool(connectionString: string): Promise<void> {
  if (!connectionString) return;
  const { configureDb } = await import('../src/core/db');
  configureDb({ connectionString });
}

await setup();

// Every handler result exercised by a test is checked against its contract's
// output schema; drift surfaces as a 500 in the test that hit it (G9).
const { configureOutputValidation } = await import('../src/core/operation');
configureOutputValidation('throw');
