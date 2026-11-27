/**
 * Where a postgres connection string really connects, resolved the way pg
 * resolves it, so a guard can judge the server pg will dial instead of the one
 * a URL appears to name.
 *
 * `new URL()` is not that answer. pg parses with `pg-connection-string`, where a
 * `?host=` or `?port=` query parameter overrides the authority, `?host=/dir` is
 * a unix socket, and whatever the URL leaves out comes from `PGHOST` / `PGPORT`
 * / `PGDATABASE` / `PGUSER` and then pg's own defaults. Reading the authority
 * alone would wave `postgres://…/budgetnew_dev?host=production` through.
 */
import type { ClientConfig } from 'pg';
import { parse as parseConnectionString, type ConnectionOptions } from 'pg-connection-string';

export interface PgTarget {
  host: string;
  port: number;
  /** The database the server will open; `''` when nothing names one. */
  database: string;
  /** The role pg will authenticate as; `''` when nothing names one. */
  user: string;
  /** True when the host is a socket path, so no network host is involved. */
  socket: boolean;
}

/** pg's own fallbacks (`pg/lib/defaults.js`); pg has no default database or user. */
const DEFAULT_HOST = 'localhost';
const DEFAULT_PORT = '5432';

/** pg's `val()`: the parsed option, then the `PG*` variable, then the default. */
function pick(...values: ReadonlyArray<string | null | undefined>): string {
  for (const value of values) {
    if (typeof value === 'string' && value !== '') return value;
  }
  return '';
}

/**
 * Resolve `connectionString` exactly as pg's `ConnectionParameters` does, with
 * `env` standing in for `process.env` (the tests use it to prove the fallbacks).
 */
export function resolveTarget(connectionString: string, env: NodeJS.ProcessEnv = process.env): PgTarget {
  return targetOf(parseOrFail(connectionString), env);
}

function parseOrFail(connectionString: string): ConnectionOptions {
  try {
    return parseConnectionString(connectionString);
  } catch (err) {
    throw new Error(`not a postgres connection string: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function targetOf(parsed: ConnectionOptions, env: NodeJS.ProcessEnv): PgTarget {
  const user = pick(parsed.user, env.PGUSER, env.USER);
  const database = pick(parsed.database, env.PGDATABASE, user);
  const host = pick(parsed.host, env.PGHOST, DEFAULT_HOST);
  const port = Number(pick(parsed.port, env.PGPORT, DEFAULT_PORT));
  if (Number.isInteger(port) === false || port <= 0 || port > 65_535) {
    throw new Error(`not a postgres server: the resolved port is "${pick(parsed.port, env.PGPORT, DEFAULT_PORT)}"`);
  }
  return { host, port, database, user, socket: host.startsWith('/') };
}

/** `[::1]` and `::1` are one address; case never distinguishes hosts. */
export function normalizeHost(host: string): string {
  return host.trim().toLowerCase().replace(/^\[(.*)\]$/, '$1');
}

/** Hosts that only ever mean this machine, as pg may spell them. */
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', 'localhost', '::1', '::ffff:127.0.0.1']);

export function isLoopback(host: string): boolean {
  return LOOPBACK_HOSTS.has(normalizeHost(host));
}

/**
 * Hosts a local write may reach: this machine and the address the container VM
 * answers the dev database on. Everything else is somebody else's server.
 */
const LOCAL_WRITE_HOSTS: ReadonlySet<string> = new Set([...LOOPBACK_HOSTS, '192.168.65.2']);

export function isLocalWriteHost(host: string): boolean {
  return LOCAL_WRITE_HOSTS.has(normalizeHost(host));
}

/** What the host list looks like in a refusal message. */
export const LOCAL_WRITE_HOST_LIST = [...LOCAL_WRITE_HOSTS].join(', ');

/**
 * One machine under many names: `localhost`, `127.0.0.1` and `::1` all reach
 * the port-forward on this Mac, so a write guard cannot tell them apart.
 */
function serverHost(host: string): string {
  const normalized = normalizeHost(host);
  return LOOPBACK_HOSTS.has(normalized) ? 'loopback' : normalized;
}

/** Two targets are one server when pg would dial the same machine and port. */
export function sameServer(a: PgTarget, b: PgTarget): boolean {
  return serverHost(a.host) === serverHost(b.host) && a.port === b.port;
}

/**
 * The same server and the same database: the one pair where a write would land
 * on the database the source is reading. Same server with another database is a
 * different database (the fake-replica smoke run relies on exactly that).
 */
export function sameDatabase(a: PgTarget, b: PgTarget): boolean {
  return sameServer(a, b) && a.database === b.database;
}

/** `host:port/database` — never the user or the password. */
export function describeTarget(target: PgTarget): string {
  return `${normalizeHost(target.host)}:${target.port}/${target.database}`;
}

/**
 * The URL keys this command understands. Everything else — `?options=` above
 * all, which pg's `Object.assign({}, config, parse(url))` would let replace the
 * session options that keep the replica read-only and bounded — is refused.
 */
const ALLOWED_URL_KEYS: ReadonlySet<string> = new Set([
  'user',
  'password',
  'host',
  'port',
  'database',
  'sslmode',
  'ssl',
]);

export interface ResolvedConnection {
  target: PgTarget;
  /**
   * What pg is handed: the resolved fields, never the URL. A config object has
   * no `connectionString` for pg to re-parse, so nothing in the URL can override
   * `options`, and a password put here survives a `#fragment` that would swallow
   * an appended `?password=`.
   */
  client: ClientConfig;
}

/**
 * `config.ssl` as pg's own connection parameters read it: a boolean, an option
 * object, or the two strings pg understands (`'true'`, `'no-verify'`). Anything
 * else is refused rather than dropped, because dropping it would connect without
 * the TLS the URL asked for.
 */
function clientSsl(ssl: ConnectionOptions['ssl'], label: string): ClientConfig['ssl'] {
  if (ssl === 'true') return true;
  if (ssl === 'no-verify') return { rejectUnauthorized: false };
  if (typeof ssl === 'boolean') return ssl;
  // `cert: null` is this parser's "no client certificate"; pg wants it absent.
  if (ssl !== null && typeof ssl === 'object') return { ...ssl, cert: ssl.cert ?? undefined };
  throw new Error(`${label} carries an ssl option this command does not understand`);
}

/**
 * One parse, two answers: the server pg will dial and the config object to hand
 * it. `label` names the variable in a refusal (`PROD_REPLICA_URL`, `DATABASE_URL`).
 */
export function resolveConnection(
  connectionString: string,
  env: NodeJS.ProcessEnv = process.env,
  label = 'the connection string',
): ResolvedConnection {
  const parsed = parseOrFail(connectionString);
  const unexpected = Object.keys(parsed)
    .filter((key) => ALLOWED_URL_KEYS.has(key) === false)
    .sort();
  if (unexpected.length > 0) {
    throw new Error(
      `${label} carries ${unexpected.map((key) => `?${key}=`).join(', ')}, which this command does not accept: a connection option would override the session's read-only mode and timeouts. Allowed: ?sslmode=`,
    );
  }
  const target = targetOf(parsed, env);
  const client: ClientConfig = { host: target.host, port: target.port, database: target.database };
  if (target.user !== '') client.user = target.user;
  const password = parsed.password ?? '';
  if (password !== '') client.password = password;
  if (parsed.ssl !== undefined) client.ssl = clientSsl(parsed.ssl, label);
  return { target, client };
}
