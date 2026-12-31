/**
 * Local write side of the importer: replaces one budget's rows on the local dev
 * database inside a single transaction, in dependency order.
 *
 * Idempotency: the transaction deletes every row the import owns (the plan's
 * tables child-first, then the users nothing else references) and inserts the
 * plan parent-first. A second run leaves the served content identical, which
 * the caller proves by comparing the before/after fingerprints this module
 * returns (`tableStats`) and, for a replica copy, row for row (`planMismatches`).
 *
 * Order and scope come from the copy allowlist (`./allowlist`): a table reaches
 * this module only if the allowlist copies it, and the plan decides which of
 * them carry rows. Timestamps the source does not carry are DB defaults: they
 * are regenerated each run and are NOT part of a fingerprint.
 */
import pg from 'pg';

import { FILLED } from '../../src/connections/unfilled';

import { COPIED, COPIED_BY_TABLE, USERS, USERS_TABLE, contractDrift, rowKeyOf, type CopiedTable } from './allowlist';
import type { ImportPlan, PreparedTable } from './map';
import { quoteIdent, quoteIdents } from './sql';
import {
  LOCAL_WRITE_HOST_LIST,
  describeTarget,
  isLocalWriteHost,
  normalizeHost,
  resolveConnection,
  sameDatabase,
  type PgTarget,
} from './target';

type RowList = ReadonlyArray<Readonly<Record<string, unknown>>>;
type RowsByTable = Record<string, RowList>;

/** Parent-first (`users` is written from `plan.users` before any of these). */
const INSERT_ORDER: readonly string[] = COPIED.map((t) => t.table);

/**
 * Child-first: the allowlist order reversed, so payees/categories/groups are
 * gone before the accounts they may point at, accounts before the connections
 * they hang off, budgets before the users that own them.
 */
const DELETE_ORDER: readonly string[] = [...INSERT_ORDER].reverse();

/** Columns omitted on insert and set by a post-insert fixup (the accounts<->payees cycle). */
const CYCLE_COLUMNS: Record<string, string[]> = {
  accounts: ['transfer_payee_id'],
  payees: ['transfer_account_id'],
};

/** Rows per INSERT statement, so a wide table stays under the 65535-parameter limit. */
const INSERT_CHUNK_ROWS = 400;

export interface TableStat {
  rows: number;
  fingerprint: string;
}

/** `users` first, then the plan's tables, as one table -> rows map. */
export function tableRows(plan: ImportPlan): RowsByTable {
  const out: RowsByTable = { users: plan.users };
  for (const t of plan.tables) out[t.table] = t.rows;
  return out;
}

function scopeSql(table: string, plan: ImportPlan, rows: RowList): { sql: string; params: unknown[] } {
  const copied: CopiedTable | undefined = COPIED_BY_TABLE[table];
  const scope = table === USERS_TABLE ? 'referenced-users' : copied?.scope;
  switch (scope) {
    case 'budget':
      return { sql: 'budget_id = $1', params: [plan.budgetId] };
    case 'budget-id':
      return { sql: 'id = $1', params: [plan.budgetId] };
    case 'budget-accounts':
      return { sql: 'account_id IN (SELECT id FROM public.accounts WHERE budget_id = $1)', params: [plan.budgetId] };
    case 'budget-connections':
      return {
        sql: 'id IN (SELECT connection_id FROM public.accounts WHERE budget_id = $1 AND connection_id IS NOT NULL)',
        params: [plan.budgetId],
      };
    case 'referenced-users': {
      const ids = rows.map((r) => r.id).filter((id): id is string => typeof id === 'string');
      return { sql: 'id = ANY($1::text[])', params: [ids] };
    }
    default:
      throw new Error(`table ${table} is not in the copy allowlist (scripts/import-prod/allowlist.ts)`);
  }
}

/**
 * The columns a comparison looks at: the contract's own, never `select *`, so a
 * column the contract does not carry cannot leak into a fingerprint or a
 * row-for-row diff — and only the ones the plan actually writes, so a column the
 * source leaves to its local default (the HTTP plan's `users.created_at`) is not
 * compared against a value that is regenerated every run. `budgets.revision` is
 * in neither set: any write bumps it, so it is restored after the insert.
 */
function comparedColumns(table: string, rows: RowList): readonly string[] {
  const copied: CopiedTable | undefined = COPIED_BY_TABLE[table];
  if (copied === undefined) throw new Error(`table ${table} is not in the copy allowlist (scripts/import-prod/allowlist.ts)`);
  const contract = [...copied.columns, ...Object.keys(copied.rewritten ?? {})];
  if (rows.length === 0) return contract;
  const written = new Set(Object.keys(rows[0]));
  return contract.filter((c) => written.has(c));
}


async function scopeFingerprint(client: pg.PoolClient, table: string, plan: ImportPlan, rows: RowList): Promise<TableStat> {
  const scope = scopeSql(table, plan, rows);
  // Ordering by the hash of each row makes the aggregate stable without a
  // primary key (several copied tables have none); equal rows are equal text,
  // so their relative order cannot change the result.
  const result = await client.query(
    `SELECT count(*)::int AS n,
            md5(coalesce(string_agg(row_to_json(x)::text, '|' ORDER BY md5(row_to_json(x)::text)), '')) AS fp
       FROM (SELECT ${quoteIdents(comparedColumns(table, rows))} FROM public.${table} WHERE ${scope.sql}) x`,
    scope.params,
  );
  const row = result.rows[0] as { n: number; fp: string };
  return { rows: row.n, fingerprint: row.fp };
}

/** Rows + content fingerprint for every table of the plan, on the local database. */
export async function tableStats(client: pg.PoolClient, plan: ImportPlan): Promise<Record<string, TableStat>> {
  const rows = tableRows(plan);
  const out: Record<string, TableStat> = {};
  for (const table of Object.keys(rows)) {
    out[table] = await scopeFingerprint(client, table, plan, rows[table]);
  }
  return out;
}

/**
 * Users are shared between budgets: production's owner may also own (or be a
 * member of) another budget already in the local database. Deleting such a row
 * would either strip that budget's owner or fail on the FK, so refuse up front
 * with the reason instead of an opaque constraint error mid-transaction.
 */
async function assertUsersDeletable(client: pg.PoolClient, plan: ImportPlan): Promise<void> {
  const ids = plan.users.map((u) => u.id).filter((id): id is string => typeof id === 'string');
  if (ids.length === 0) return;
  const result = await client.query<{ id: string; name: string }>(
    `SELECT b.id, b.name
       FROM public.budgets b
      WHERE b.id <> $2
        AND (b.owner_user_id = ANY($1::text[])
             OR EXISTS (SELECT 1 FROM public.budget_members m WHERE m.budget_id = b.id AND m.user_id = ANY($1::text[])))`,
    [ids, plan.budgetId],
  );
  if (result.rows.length === 0) return;
  const list = result.rows.map((r) => `${r.name} (${r.id})`).join(', ');
  throw new Error(
    `refusing to replace the copy: its users are shared with other local budgets (${list}). Import into a database that does not have those budgets, or delete them first`,
  );
}

/**
 * A connection belongs to a person, not to a budget: `accounts.connection_id`
 * is a nullable FK with `ON DELETE SET NULL`, so deleting one the copy owns
 * would silently unlink another local budget's accounts. Refuse with the
 * budget names instead, the same way users shared between budgets are refused.
 */
async function assertConnectionsFree(client: pg.PoolClient, plan: ImportPlan, rows: RowsByTable): Promise<void> {
  if (rows.connections === undefined) return;
  const scope = scopeSql('connections', plan, rows.connections);
  const result = await client.query<{ name: string }>(
    `SELECT DISTINCT b.name
       FROM public.accounts a
       JOIN public.budgets b ON b.id = a.budget_id
      WHERE a.connection_id IN (SELECT id FROM public.connections WHERE ${scope.sql})
        AND a.budget_id <> $${scope.params.length + 1}
      ORDER BY b.name`,
    [...scope.params, plan.budgetId],
  );
  if (result.rows.length === 0) return;
  const list = result.rows.map((r) => r.name).join(', ');
  throw new Error(
    `refusing to replace the copy: its bank connections are linked to accounts of other local budgets (${list}). Deleting them would unlink those accounts; delete those budgets first, or import into a database without them`,
  );
}

/** The column that links a table's rows to the budget for the two subquery scopes. */
function scopeIdColumn(table: string): string | null {
  const scope = COPIED_BY_TABLE[table]?.scope;
  if (scope === 'budget-accounts') return 'account_id';
  if (scope === 'budget-connections') return 'id';
  return null;
}

/**
 * Delete what this plan owns, and nothing else: only the tables the plan
 * carries rows for, so a source that copies fewer tables (the HTTP API) never
 * clears engine state a previous replica copy wrote.
 *
 * Two scopes find their rows through `accounts`, which is deleted before
 * `connections` (accounts.connection_id → connections). Their ids are captured
 * before the first delete, so the rows the previous run wrote still go.
 */
async function deleteScoped(client: pg.PoolClient, plan: ImportPlan, rows: RowsByTable): Promise<void> {
  await assertUsersDeletable(client, plan);
  await assertConnectionsFree(client, plan, rows);
  const owned = DELETE_ORDER.filter((table) => rows[table] !== undefined);
  const captured = new Map<string, unknown[]>();
  for (const table of owned) {
    const column = scopeIdColumn(table);
    if (column === null) continue;
    const scope = scopeSql(table, plan, rows[table]);
    const found = await client.query<{ id: unknown }>(
      `SELECT ${quoteIdent(column)} AS id FROM public.${table} WHERE ${scope.sql}`,
      scope.params,
    );
    captured.set(table, found.rows.map((r) => r.id));
  }
  // Payees must go while accounts are still there for their transfer link, and
  // accounts while payees still point back: break the cycle before either side.
  if (rows.accounts !== undefined) {
    await client.query('UPDATE public.accounts SET transfer_payee_id = NULL WHERE budget_id = $1', [plan.budgetId]);
  }
  if (rows.payees !== undefined) {
    await client.query('UPDATE public.payees SET transfer_account_id = NULL WHERE budget_id = $1', [plan.budgetId]);
  }
  for (const table of owned) {
    const ids = captured.get(table);
    if (ids !== undefined) {
      await client.query(`DELETE FROM public.${table} WHERE "${scopeIdColumn(table) ?? 'id'}" = ANY($1::text[])`, [ids]);
      continue;
    }
    const scope = scopeSql(table, plan, rows[table]);
    await client.query(`DELETE FROM public.${table} WHERE ${scope.sql}`, scope.params);
  }
  const users = scopeSql(USERS_TABLE, plan, plan.users);
  await client.query(`DELETE FROM public.${USERS_TABLE} WHERE ${users.sql}`, users.params);
}

/** pg sends a JavaScript array as a Postgres array, which a jsonb column refuses: a list there has to go as JSON text. */
async function jsonbColumns(client: pg.PoolClient, table: string): Promise<ReadonlySet<string>> {
  const result = await client.query<{ column_name: string }>(
    `SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1 AND data_type = 'jsonb'`,
    [table],
  );
  return new Set(result.rows.map((r) => r.column_name));
}

/**
 * Insert the plan's rows. `OVERRIDING SYSTEM VALUE` keeps an identity column
 * (`payee_renaming_rules.seq`) at the value the source has instead of
 * renumbering it, and is a no-op on the tables without one.
 */
async function insertRows(client: pg.PoolClient, table: string, rows: RowList): Promise<number> {
  if (rows.length === 0) return 0;
  const cycle = CYCLE_COLUMNS[table] ?? [];
  const columns = Object.keys(rows[0]).filter((c) => cycle.includes(c) === false);
  const colList = quoteIdents(columns);
  const jsonColumns = await jsonbColumns(client, table);
  let written = 0;
  for (let start = 0; start < rows.length; start += INSERT_CHUNK_ROWS) {
    const chunk = rows.slice(start, start + INSERT_CHUNK_ROWS);
    const params: unknown[] = [];
    const tuples = chunk.map((row) => {
      const placeholders = columns.map((c) => {
        const value = row[c];
        params.push(jsonColumns.has(c) && Array.isArray(value) ? JSON.stringify(value) : value);
        return `$${params.length}`;
      });
      return `(${placeholders.join(', ')})`;
    });
    await client.query(
      `INSERT INTO public.${table} (${colList}) OVERRIDING SYSTEM VALUE VALUES ${tuples.join(', ')}`,
      params,
    );
    written += chunk.length;
  }
  return written;
}

async function fixupCycleColumns(client: pg.PoolClient, table: string, rows: RowList): Promise<void> {
  for (const column of CYCLE_COLUMNS[table] ?? []) {
    for (const row of rows) {
      const value = row[column];
      if (value == null) continue;
      await client.query(`UPDATE public.${table} SET "${column}" = $1 WHERE id = $2`, [value, row.id]);
    }
  }
}

/**
 * Say about the copy what the source says about these rows, or the local worker reports their bank columns as never filled:
 * they are older than the local migration that added the columns. A record about the rows the copy replaces goes.
 */
async function recordBankColumns(client: pg.PoolClient, plan: ImportPlan): Promise<void> {
  if (plan.bankColumnsFilled === undefined) return;
  const name = `${FILLED}:${plan.budgetId}`;
  await client.query('DELETE FROM public.one_time_jobs WHERE name = $1', [name]);
  if (plan.bankColumnsFilled) await client.query('INSERT INTO public.one_time_jobs (name, result) VALUES ($1, $2)', [name, { imported: true }]);
}

/**
 * Replace one budget's rows on the local database in a single transaction.
 * Returns rows written per table, keyed exactly like `planCounts` (the plan's
 * own accounts), so a caller can compare the two maps directly.
 *
 * `budget_revision_bump` is a DEFERRABLE INITIALLY DEFERRED constraint trigger
 * on every written table, so it fires once at COMMIT and moves
 * `budgets.revision` past the value production reported. Forcing it to fire
 * inside the transaction and then re-setting the column keeps the local row
 * identical to production — the fingerprint the caller compares depends on it.
 */
export async function replaceBudget(pool: pg.Pool, plan: ImportPlan): Promise<Record<string, number>> {
  const rows = tableRows(plan);
  const client = await pool.connect();
  const written: Record<string, number> = {};
  try {
    await client.query('BEGIN');
    await deleteScoped(client, plan, rows);
    written.users = await insertRows(client, USERS_TABLE, plan.users);
    for (const table of INSERT_ORDER) {
      if (rows[table] === undefined) continue;
      written[table] = await insertRows(client, table, rows[table]);
    }
    for (const table of Object.keys(CYCLE_COLUMNS)) await fixupCycleColumns(client, table, rows[table] ?? []);
    await recordBankColumns(client, plan);
    await client.query('SET CONSTRAINTS ALL IMMEDIATE');
    await client.query('UPDATE public.budgets SET revision = $1 WHERE id = $2', [plan.budgetRevision, plan.budgetId]);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
  return written;
}

/** One cell, typed the same on both sides of a comparison. */
function cell(value: unknown): string {
  if (value === null || value === undefined) return '\u0000';
  if (value instanceof Date) return `d${value.toISOString()}`;
  if (Buffer.isBuffer(value)) return `b${value.toString('hex')}`;
  if (typeof value === 'object') return `j${stableJson(value)}`;
  return String(value);
}

/** JSON with sorted keys, so a jsonb value compares regardless of key order. */
function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableJson((value as Record<string, unknown>)[k])}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function rowKey(row: Readonly<Record<string, unknown>>, columns: readonly string[]): string {
  return columns.map((c) => cell(row[c])).join('\u0001');
}

/**
 * Row-for-row comparison of the local database against the plan, for a copy
 * whose rows come from the database itself (the replica source): same rows,
 * same cells, and a named column per difference. Differences are reported,
 * never silently accepted.
 *
 * Not for the HTTP source: there the plan is JSON wire data (dates as strings,
 * money as numbers), which does not compare cell for cell with pg's typed rows.
 */
export async function planMismatches(client: pg.PoolClient, plan: ImportPlan): Promise<string[]> {
  const rows = tableRows(plan);
  const problems: string[] = [];
  for (const table of Object.keys(rows)) {
    const expected = rows[table];
    const copied: CopiedTable | undefined = COPIED_BY_TABLE[table];
    if (copied === undefined) throw new Error(`table ${table} is not in the copy allowlist (scripts/import-prod/allowlist.ts)`);
    const columns = comparedColumns(table, expected);
    const key = rowKeyOf(copied);
    const scope = scopeSql(table, plan, expected);
    const local = await client.query<Record<string, unknown>>(
      `SELECT ${quoteIdents(columns)} FROM public.${table} WHERE ${scope.sql}`,
      scope.params,
    );
    const localByKey = new Map<string, Record<string, unknown>>();
    for (const row of local.rows) localByKey.set(rowKey(row, key), row);
    const expectedByKey = new Map<string, Readonly<Record<string, unknown>>>();
    for (const row of expected) expectedByKey.set(rowKey(row, key), row);
    const missing = [...expectedByKey.keys()].filter((k) => localByKey.has(k) === false);
    const extra = [...localByKey.keys()].filter((k) => expectedByKey.has(k) === false);
    if (missing.length > 0 || extra.length > 0) {
      problems.push(
        `${table}: ${expected.length} expected vs ${local.rows.length} local rows (${missing.length} missing, ${extra.length} unexpected)`,
      );
      for (const k of missing.slice(0, 2)) problems.push(`  ${table} missing: ${showKey(k)}`);
      for (const k of extra.slice(0, 2)) problems.push(`  ${table} unexpected: ${showKey(k)}`);
      continue;
    }
    const differing: string[] = [];
    for (const [k, want] of expectedByKey) {
      const got = localByKey.get(k) ?? {};
      const cells = columns
        .filter((c) => cell(want[c]) !== cell(got[c]))
        .map((c) => `${c} expected ${cell(want[c])}, local ${cell(got[c])}`);
      if (cells.length === 0) continue;
      differing.push(`  ${table} ${showKey(k)}: ${cells.slice(0, 4).join('; ')}`);
    }
    if (differing.length > 0) {
      problems.push(`${table}: ${differing.length} rows differ from the snapshot`);
      problems.push(...differing.slice(0, 3));
    }
  }
  return problems;
}

/** A row key as readable text, for a mismatch line. */
function showKey(key: string): string {
  return key.replaceAll('\u0001', ' | ').replaceAll('\u0000', 'NULL');
}

export interface AccountBalance {
  id: string;
  name: string;
  /** Cleared + uncleared, in milliunits, as stored on the account row (the source's number). */
  stored: number;
  /** Recomputed from the local transaction rows (non-deleted), milliunits. */
  fromTransactions: number;
}

/**
 * The local `users.id` for an e-mail, or null when this database has no such
 * row. With auth off the API resolves every request to one fixed dev user, so
 * the copy needs that user as a member to be readable on this machine.
 */
export async function findUserIdByEmail(client: pg.PoolClient, email: string): Promise<string | null> {
  const result = await client.query<{ id: string }>('SELECT id FROM public.users WHERE email = $1', [email]);
  return result.rows[0]?.id ?? null;
}

/** Per-account balances from the local database, stored vs recomputed from transactions. */
export async function localAccountBalances(client: pg.PoolClient, budgetId: string): Promise<AccountBalance[]> {
  const result = await client.query<{ id: string; name: string; stored: number; from_transactions: number }>(
    `SELECT a.id, a.name,
            (a.cleared_balance + a.uncleared_balance)::bigint AS stored,
            coalesce((SELECT sum(t.amount) FROM public.transactions t
                       WHERE t.account_id = a.id AND NOT t.deleted), 0)::bigint AS from_transactions
       FROM public.accounts a
      WHERE a.budget_id = $1 AND NOT a.deleted
      ORDER BY a.sort_order`,
    [budgetId],
  );
  return result.rows.map((r) => ({
    id: r.id,
    name: r.name,
    stored: Number(r.stored),
    fromTransactions: Number(r.from_transactions),
  }));
}

/** Databases this command may write: the local dev/test ones, never anything else. */
const LOCAL_DATABASE = /^budgetnew_[a-z0-9_]+$/;

/**
 * Refuse a write target that is not a local `budgetnew_*` database, and refuse
 * the source itself. Both sources write through this check, so no flag, no
 * environment file and no typo can point the importer at production.
 *
 * The target is resolved the way pg resolves it (`resolveConnection`), not the
 * way the URL reads: `?host=`/`?port=`, a socket path, or a `PGHOST`-style
 * fallback all move the server a URL appears to name, and every one of them is
 * judged here on where pg will actually connect. A query key the command does
 * not accept (anything but `sslmode`) is refused outright, so `?options=` cannot
 * reach the write pool.
 *
 * `readTarget` is the server the source reads, already resolved (the replica);
 * the HTTP source passes null.
 */
export function assertLocalTarget(
  localUrl: string,
  readTarget: PgTarget | null,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const local = resolveConnection(localUrl, env, 'DATABASE_URL').target;
  if (local.socket) {
    throw new Error(
      `refusing to write: DATABASE_URL resolves to the unix socket ${local.host}, and only a budgetnew_* database on this machine or its container VM may be written`,
    );
  }
  if (LOCAL_DATABASE.test(local.database) === false) {
    throw new Error(
      `refusing to write: DATABASE_URL names the database "${local.database}", and only budgetnew_* databases are ours (budgetnew_dev, budgetnew_test_*). Point DATABASE_URL at the local dev database`,
    );
  }
  if (isLocalWriteHost(local.host) === false) {
    throw new Error(
      `refusing to write: DATABASE_URL points at ${normalizeHost(local.host)}, which is not this machine or the local database host (${LOCAL_WRITE_HOST_LIST})`,
    );
  }
  if (readTarget === null) return;
  if (sameDatabase(local, readTarget)) {
    throw new Error(
      `refusing to write: DATABASE_URL is the database the source reads (${describeTarget(local)}). The replica is read, never written`,
    );
  }
}

/** Total rows the plan will write, per table (the source's count). */
export function planCounts(plan: ImportPlan): Record<string, number> {
  const out: Record<string, number> = { users: plan.users.length };
  for (const t of plan.tables) out[t.table] = t.rows.length;
  return out;
}

/** Every table of the local `public` schema, for the allowlist's completeness check. */
export async function publicTableNames(client: pg.PoolClient): Promise<string[]> {
  const result = await client.query<{ table_name: string }>(
    `SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
      ORDER BY table_name`,
  );
  return result.rows.map((r) => r.table_name);
}

/**
 * The local schema against the copy contract, both directions: a local column
 * the contract does not classify would be silently left out, and a contracted
 * column this database lacks would fail mid-insert. Refused before the read.
 */
export async function localContractDrift(client: pg.PoolClient): Promise<string[]> {
  const contracted = [...COPIED, USERS];
  const result = await client.query<{ table_name: string; column_name: string }>(
    `SELECT table_name, column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = ANY($1::text[])
      ORDER BY table_name, ordinal_position`,
    [contracted.map((t) => t.table)],
  );
  const byTable: Record<string, string[]> = {};
  for (const row of result.rows) (byTable[row.table_name] ??= []).push(row.column_name);
  const problems: string[] = [];
  for (const copied of contracted) problems.push(...contractDrift('local', copied.table, byTable[copied.table] ?? []));
  return problems;
}

/** Local people, by id and e-mail: what a production user can be matched against. */
export async function localUsers(client: pg.PoolClient): Promise<Array<{ id: string; email: string | null }>> {
  const result = await client.query<{ id: string; email: string | null }>('SELECT id, email FROM public.users');
  return result.rows;
}

/**
 * `users.google_sub` is unique and the copy never merges two people: fail with
 * the reason before the transaction instead of on an opaque unique violation.
 * The source's users are matched by e-mail upstream, so only rows whose sign-in
 * identity is already taken by a different local id reach this check.
 */
export async function assertSignInFree(client: pg.PoolClient, users: RowList): Promise<void> {
  const subs = users.map((u) => u.google_sub).filter((v): v is string => typeof v === 'string');
  if (subs.length === 0) return;
  const ids = users.map((u) => u.id).filter((v): v is string => typeof v === 'string');
  const result = await client.query<{ id: string; email: string | null; google_sub: string }>(
    'SELECT id, email, google_sub FROM public.users WHERE google_sub = ANY($1::text[]) AND id <> ALL($2::text[])',
    [subs, ids],
  );
  for (const row of result.rows) {
    throw new Error(
      `the local database already signs in ${row.email ?? row.id} with google_sub ${row.google_sub}; production's user has the same sign-in identity under another id (${ids.join(', ')}). Remove that local user, or import into a database without it`,
    );
  }
}

export type { PreparedTable };
