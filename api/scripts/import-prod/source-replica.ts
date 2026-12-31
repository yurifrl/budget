/**
 * Production read side of the importer, replica flavour: one plain-SQL session
 * against the production read-only replica (reached through a port-forward on
 * this Mac, or from inside the network), one query per allowlisted table.
 *
 * Nobody ever writes production here. The session is opened in a READ ONLY,
 * REPEATABLE READ transaction, the server's own read-only mode is asserted back
 * from the server, and a server that is not in recovery (a primary) is refused
 * unless the operator says so. The password is read from a file this Mac keeps
 * for this command only; it never comes from the command line and is never
 * printed (errors are scrubbed).
 */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';

import pg, { type ClientConfig } from 'pg';

import { FILLED } from '../../src/connections/unfilled';

import { COPIED, SCOPE_WHERE, USERS, USERS_TABLE, contractDrift } from './allowlist';
import type { PreparedTable } from './map';
import { quoteIdents } from './sql';
import { describeTarget, isLoopback, resolveConnection, type PgTarget } from './target';
import { isId } from '@shared/id';

export type Row = Readonly<Record<string, unknown>>;

export interface ReplicaSnapshot {
  budgetId: string;
  budgetName: string;
  budgetRevision: number;
  /** The people the copied rows reference. */
  users: readonly Row[];
  /** One entry per copied table, in insert order. */
  tables: PreparedTable[];
  /** Is it on record that the bank columns of the budget's rows were filled (`one_time_jobs`)? */
  bankColumnsFilled: boolean;
}

export interface ReplicaConfig {
  /**
   * What pg is handed: the resolved fields, the password included. Never the
   * URL — a config object has no `connectionString` for pg to re-parse, so no
   * query parameter can override the read-only session options set below.
   */
  client: ClientConfig;
  /** `user@host:port/database`, no password, safe to log. */
  redacted: string;
  /** The server pg will dial, resolved from the URL and the `PG*` fallbacks. */
  target: PgTarget;
  /** The file the password came from; null when the URL already carried it. */
  passwordFile: string | null;
}
/** The schemes pg accepts; `pg-connection-string` itself does not check them. */
const POSTGRES_URL = /^postgres(ql)?:\/\//i;
/** Default of the password file this Mac keeps for the import command. */
const DEFAULT_PASSWORD_FILE = join(homedir(), '.config/budget/prod-replica-password');

function fail(message: string): never {
  throw new Error(message);
}

/** Read the password the operator keeps for this command (file, not shell). */
function readPasswordFile(path: string): string {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    fail(
      `cannot read the replica password file ${path}: put the production replica password in that file (or point PROD_REPLICA_PASSWORD_FILE at the file that has it)`,
    );
  }
  const password = text.trim();
  if (password === '') fail(`the replica password file ${path} is empty`);
  return password;
}

/**
 * `PROD_REPLICA_URL` carries the connection; when it has no password the
 * password comes from `PROD_REPLICA_PASSWORD_FILE` (default:
 * `~/.config/budget/prod-replica-password`). A URL that already has a password
 * wins, and the file is not read at all.
 *
 * Nothing here uses `new URL`: the URL is read by the parser pg itself uses, so
 * what this function reports is the server pg will dial. A query key other than
 * `sslmode` is refused — `?options=` would otherwise replace the session
 * options that keep the replica read-only.
 */
export function replicaConfig(env: NodeJS.ProcessEnv): ReplicaConfig {
  const raw = (env.PROD_REPLICA_URL ?? '').trim();
  if (raw === '') {
    fail(
      'PROD_REPLICA_URL is not set: export it from the production replica runbook (port-forward first, then export, run, close the forward)',
    );
  }
  if (POSTGRES_URL.test(raw) === false) fail('PROD_REPLICA_URL must be a postgres:// URL');
  const resolved = resolveConnection(raw, env, 'PROD_REPLICA_URL');
  const inline = resolved.client.password ?? '';
  const passwordFile = inline === '' ? resolvePasswordFile(env) : null;
  const password = passwordFile === null ? inline : readPasswordFile(passwordFile);
  return {
    client: password === '' ? resolved.client : { ...resolved.client, password },
    redacted: `${resolved.target.user === '' ? '' : `${resolved.target.user}@`}${describeTarget(resolved.target)}`,
    target: resolved.target,
    passwordFile,
  };
}

function resolvePasswordFile(env: NodeJS.ProcessEnv): string {
  const configured = (env.PROD_REPLICA_PASSWORD_FILE ?? '').trim();
  if (configured === '') return DEFAULT_PASSWORD_FILE;
  return isAbsolute(configured) ? configured : resolve(configured);
}

/**
 * A password for a production read-only replica must not travel to a host
 * nobody named. Loopback (the usual `kubectl port-forward`) is fine; anything
 * else needs the explicit flag.
 */
export function assertHostAllowed(config: ReplicaConfig, allowRemoteHost: boolean): void {
  if (allowRemoteHost) return;
  if (isLoopback(config.target.host)) return;
  fail(
    `refusing to send the replica credential to ${describeTarget(config.target)}: it is not loopback. Port-forward the replica and use 127.0.0.1, or pass --allow-remote-host when the host really is the replica`,
  );
}

export interface ReplicaSession {
  client: pg.Client;
  /** What the server said about itself: true for a streaming replica. */
  inRecovery: boolean;
  /** The statement timeout the session runs under, milliseconds. */
  statementTimeoutMs: number;
  /** Rollback and close; never throws (the caller is already reporting). */
  close: () => Promise<void>;
}

/**
 * Open the read-only session. `statement_timeout` bounds every query so a
 * forgotten port-forward cannot hang the import; `default_transaction_read_only`
 * is set on the connection too, so even a query outside the transaction fails.
 */
export async function connectReplica(
  config: ReplicaConfig,
  options: { allowPrimary?: boolean; statementTimeoutMs?: number } = {},
): Promise<ReplicaSession> {
  const timeout = options.statementTimeoutMs ?? 60_000;
  const client = new pg.Client({
    ...config.client,
    application_name: 'budget-import-prod',
    connectionTimeoutMillis: 15_000,
    options: `-c default_transaction_read_only=on -c statement_timeout=${timeout} -c idle_in_transaction_session_timeout=${timeout * 2}`,
  });
  try {
    await client.connect();
  } catch (err) {
    fail(`could not connect to the replica at ${config.redacted}: ${describe(err, config)}`);
  }
  const close = async (): Promise<void> => {
    await client.query('rollback').catch(() => undefined);
    await client.end().catch(() => undefined);
  };
  try {
    await client.query('begin isolation level repeatable read read only');
    const readOnly = await client.query<{ transaction_read_only: string }>('show transaction_read_only');
    if (readOnly.rows[0]?.transaction_read_only !== 'on') fail('the replica session is not read only; refusing to continue');
    const recovery = await client.query<{ in_recovery: boolean }>('select pg_is_in_recovery() as in_recovery');
    if (recovery.rows[0]?.in_recovery !== true && options.allowPrimary !== true) {
      fail(
        `${describeTarget(config.target)} is a primary, not a replica: point PROD_REPLICA_URL at the read-only replica, or pass --allow-primary when you know the server is read-only by another means`,
      );
    }
    return { client, close, inRecovery: recovery.rows[0]?.in_recovery === true, statementTimeoutMs: timeout };
  } catch (err) {
    await close();
    throw err instanceof Error ? err : new Error(String(err));
  }
}

/** pg errors carry host/user but never the password; strip it anyway. */
function describe(err: unknown, config: ReplicaConfig): string {
  const message = err instanceof Error ? err.message : String(err);
  const secret = typeof config.client.password === 'string' ? config.client.password : '';
  return secret === '' ? message : message.split(secret).join('***');
}


/**
 * The columns the copy reads: the contract's own list, never `select *`. A
 * table whose schema has drifted from the contract fails here, before a single
 * row is read — an extra column would be silently dropped, a missing one would
 * break a query halfway through the copy.
 */
async function replicaColumns(client: pg.Client): Promise<Record<string, readonly string[]>> {
  const copied = [...COPIED, USERS];
  const result = await client.query<{ table_name: string; column_name: string }>(
    `select table_name, column_name
       from information_schema.columns
      where table_schema = 'public' and table_name = any($1::text[])
      order by table_name, ordinal_position`,
    [copied.map((t) => t.table)],
  );
  const byTable: Record<string, string[]> = {};
  for (const row of result.rows) {
    (byTable[row.table_name] ??= []).push(row.column_name);
  }

  const problems: string[] = [];
  const select: Record<string, readonly string[]> = {};
  for (const table of copied) {
    const present = byTable[table.table] ?? [];
    if (present.length === 0) {
      problems.push(`${table.table}: the replica has no public.${table.table}; it is older than this importer`);
      continue;
    }
    problems.push(...contractDrift('replica', table.table, present));
    select[table.table] = table.columns;
  }
  if (problems.length > 0) throw new Error(problems.join('\n'));
  return select;
}

async function resolveBudget(
  client: pg.Client,
  wanted: string,
): Promise<{ id: string; name: string; revision: number }> {
  // A budget id is taken as an id; anything else is a live budget name.
  const byId = isId(wanted);
  const result = await client.query<{ id: string; name: string; revision: number }>(
    `select id, name, revision::int as revision
       from public.budgets
      where ${byId ? 'id = $1' : 'name = $1 and archived_at is null'}`,
    [wanted],
  );
  if (result.rows.length === 1) return result.rows[0];
  if (result.rows.length > 1) {
    fail(`production has more than one budget named "${wanted}"; pass the budget id to --budget instead`);
  }
  const names = await client.query<{ name: string }>(
    'select name from public.budgets where archived_at is null order by name',
  );
  const label = byId ? `id ${wanted}` : `"${wanted}"`;
  fail(`production has no live budget with ${label}. Live budgets: ${names.rows.map((r) => r.name).join(', ') || '(none)'}`);
}

/**
 * Read one budget out of production: every contracted table, in insert order,
 * then the users those rows reference. READ ONLY — the session is the guard.
 */
export async function readReplicaSnapshot(client: pg.Client, budget: string): Promise<ReplicaSnapshot> {
  const target = await resolveBudget(client, budget);
  const columns = await replicaColumns(client);
  const tables: PreparedTable[] = [];
  const referencedUsers = new Set<string>();

  for (const copied of COPIED) {
    const order = copied.orderBy === undefined ? '' : ` order by "${copied.orderBy}"`;
    const result = await client.query(
      `select ${quoteIdents(columns[copied.table])} from public.${copied.table} where ${SCOPE_WHERE[copied.scope]}${order}`,
      [target.id],
    );
    const rows = result.rows as Row[];
    tables.push({ table: copied.table, rows });
    for (const column of copied.userRefs ?? []) {
      for (const row of rows) {
        const value = row[column];
        if (typeof value === 'string') referencedUsers.add(value);
      }
    }
  }

  const filled = await client.query('select 1 from public.one_time_jobs where name in ($1, $2) limit 1', [FILLED, `${FILLED}:${target.id}`]);
  const users = await readUsers(client, columns[USERS_TABLE], [...referencedUsers]);
  return {
    budgetId: target.id,
    budgetName: target.name,
    budgetRevision: target.revision,
    users,
    tables,
    bankColumnsFilled: filled.rows.length > 0,
  };
}

async function readUsers(client: pg.Client, selected: readonly string[], ids: readonly string[]): Promise<readonly Row[]> {
  if (ids.length === 0) return [];
  const result = await client.query(
    `select ${quoteIdents(selected)} from public.${USERS_TABLE} where id = any($1::text[]) order by id`,
    [ids],
  );
  return result.rows as Row[];
}

/** Where the replica lives, for the CLI's report: host and database, no secret. */
export function replicaTargetLabel(config: ReplicaConfig): string {
  return describeTarget(config.target);
}

/**
 * The replica's own account balances, cleared + uncleared, in milliunits, for
 * the live accounts — the number the local copy must reproduce. Read from the
 * snapshot's `accounts` rows, so it needs no second query.
 */
export function replicaBalances(
  snapshot: ReplicaSnapshot,
): Array<{ id: string; name: string; stored: number; fromTransactions: number }> {
  const accounts = snapshot.tables.find((t) => t.table === 'accounts')?.rows ?? [];
  return accounts
    .filter((a) => a.deleted !== true)
    .map((a) => ({
      id: String(a.id),
      name: String(a.name),
      stored: Number(a.cleared_balance) + Number(a.uncleared_balance),
      // Filled in from the local transactions by the caller's balance check.
      fromTransactions: 0,
    }));
}
