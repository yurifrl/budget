/**
 * `task import:prod` — copy one production budget (and the users it needs) into
 * the local dev database, so real numbers can be debugged locally.
 *
 *   DATABASE_URL=postgres://postgres:postgres@127.0.0.1:55432/budgetnew_dev \
 *   bun scripts/import-prod/index.ts --source replica --budget Casa
 *
 * Two read sides, one write side:
 *
 * - `--source http` (default): the deployed HTTP API, as the stored CLI
 *   credential (`~/.config/budget/credentials.json`). Only what the API serves
 *   is copied; soft-deleted rows and engine state are named in `GAP_TABLES`.
 * - `--source replica`: the production read-only replica, reached through
 *   `PROD_REPLICA_URL` (a port-forward on this Mac by default). One read-only,
 *   REPEATABLE READ session, one query per table of the copy allowlist
 *   (`./allowlist`), so the copy is complete: deleted rows, imported bank rows
 *   and the transfer matcher / categorize state included.
 *
 * Either way production is read-only and the local `DATABASE_URL` is the only
 * database written. The source must already use short ids (the 0001 baseline):
 * a database from before that, with uuid ids, cannot be copied.
 */
import pg from 'pg';

import { budgetList } from '@shared/contracts/budget';

import { DEV_EMAIL } from '../../src/user/middleware';

import { COPIED, SKIPPED, assertSchemaClassified } from './allowlist';
import { alignUsers, buildPlan, buildReplicaPlan, type ImportPlan } from './map';
import {
  assertLocalTarget,
  assertSignInFree,
  findUserIdByEmail,
  localAccountBalances,
  localContractDrift,
  localUsers,
  planCounts,
  planMismatches,
  publicTableNames,
  replaceBudget,
  tableStats,
  type AccountBalance,
  type TableStat,
} from './sink';
import { connectSource, fetchSnapshot, sourceConfig, type ProdSnapshot } from './source';
import {
  assertHostAllowed,
  connectReplica,
  readReplicaSnapshot,
  replicaBalances,
  replicaConfig,
  replicaTargetLabel,
  type ReplicaConfig,
} from './source-replica';
import { resolveConnection } from './target';

/**
 * What an HTTP copy is missing, and why. Every read the importer uses filters
 * `deleted = false`, so production's soft-deleted rows cannot be enumerated at
 * all (there is no id list to ask for); the LIVE rows that point at them are
 * copied, and the pointer is nulled or the row dropped (see `DroppedRef` and
 * the run report). A replica copy (`--source replica`) carries all of it.
 */
export const GAP_TABLES = [
  'transactions / subtransactions, soft-deleted: the row is missing; a LIVE row pointing at one of them keeps its amount but its pointer is cut',
  'assignments whose category is soft-deleted: the assignment cannot be kept, so it is dropped',
  'categories, category_groups, accounts, payees, txn_repeat_rules, month_notes, soft-deleted: the row and every pointer to it are missing, so a retired "Transfer : <account> (deleted …)" payee cannot be reproduced',
  'connection_transactions of soft-deleted transactions: their provider row is not enumerable, so a derived installment that was later deleted cannot be reproduced',
  'account_identities (who holds each account): the local worker fills what the bank rows say at start, not what a person typed',
  'payee_merges and its rows / rules / transactions, payee_group_steps, payee_review, transfer_assignments and its rows, duplicate_steps: a merge, a transfer answer or a duplicate answer cannot be taken back in the copy, and suggestions and answered duplicates are not known there',
  'connection_events (provider sync events: payload, error)',
  'connections.next_poll_at / poll_failures (the API does not serve them; they stay at their local default, so nothing polls — bank sync is off in every copy)',
  'transfer_links / transfer_marks / transfer_hints (auto-transfer matcher state)',
  'categorize_attempts / categorize_decisions / categorize_run_progress / categorize_settings / category_suggestions (categorize engine state)',
  'rename_rule_applies / rename_rule_apply_rows (apply audit trail)',
  'rename_rule_conversions (field rules a person removed in the last hour)',
  'payee_locations (geo payee history)',
  'budgets.date_format / currency_format / last_modified_on (the switcher query omits them)',
  'jev_keys (server-side API keys, not budget data)',
] as const;

const DEFAULT_LOCAL_DB_URL = 'postgres://postgres:postgres@127.0.0.1:55432/budgetnew_dev';

type SourceName = 'http' | 'replica';

interface Args {
  budget: string;
  dryRun: boolean;
  source: SourceName;
  /** Replica only: accept a primary (`pg_is_in_recovery() = false`). */
  allowPrimary: boolean;
  /** Replica only: accept a host that is not loopback. */
  allowRemoteHost: boolean;
}

function parseArgs(argv: string[]): Args {
  const rest = argv.slice(2);
  const value = (flag: string): string => {
    const at = rest.indexOf(flag);
    return at >= 0 ? (rest[at + 1] ?? '') : '';
  };
  const budget = value('--budget');
  if (!budget) {
    throw new Error(
      'usage: import-prod --budget <budgetId|budgetName> [--source http|replica] [--dry-run] [--allow-remote-host] [--allow-primary]',
    );
  }
  const source = value('--source') || 'http';
  if (source !== 'http' && source !== 'replica') throw new Error(`--source must be http or replica, not "${source}"`);
  return {
    budget,
    dryRun: rest.includes('--dry-run'),
    source,
    allowPrimary: rest.includes('--allow-primary'),
    allowRemoteHost: rest.includes('--allow-remote-host'),
  };
}

/** Integer milliunits as a BRL string. */
const brl = (v: number): string => (v / 1000).toFixed(2);

function printTable(title: string, header: readonly [string, string], rows: ReadonlyArray<readonly [string, string]>): void {
  const w = Math.max(...[header[0], ...rows.map((r) => r[0])].map((s) => s.length));
  const vw = Math.max(...[header[1], ...rows.map((r) => r[1])].map((s) => s.length));
  console.log(`\n${title}`);
  console.log(`  ${header[0].padEnd(w)}  ${header[1].padStart(vw)}`);
  for (const [k, v] of rows) console.log(`  ${k.padEnd(w)}  ${v.padStart(vw)}`);
}

function printLines(title: string, lines: readonly string[]): void {
  console.log(`\n${title}`);
  for (const line of lines) console.log(`  - ${line}`);
}

/** A section the source wants printed before the copy's own tables. */
type Section =
  | { kind: 'table'; title: string; columns: readonly [string, string]; rows: ReadonlyArray<readonly [string, string]> }
  | { kind: 'list'; title: string; lines: readonly string[] };

/** One source's answer, ready to be written: the plan plus what to report. */
interface PreparedCopy {
  /** Where the copy came from, one line each, without secrets. */
  header: readonly string[];
  /** Source-specific sections, printed before the write. */
  sections: readonly Section[];
  plan: ImportPlan;
  /** The source's own live account balances, in milliunits. */
  balances: readonly AccountBalance[];
  /** What this copy deliberately does not contain, with the reason. */
  omissions: readonly string[];
  /** Compare the written rows cell by cell against the plan (replica only). */
  verbatim: boolean;
}

async function resolveBudget(apiUrl: string, configDir: string, wanted: string): Promise<{ id: string; name: string }> {
  const client = await connectSource(apiUrl, configDir);
  const budgets = await client.call<ReadonlyArray<{ id: string; name: string }>>(budgetList, {});
  const target = budgets.find((b) => b.id === wanted || b.name === wanted);
  if (!target) {
    throw new Error(`no budget visible to this credential matches "${wanted}" (have: ${budgets.map((b) => b.name).join(', ')})`);
  }
  return target;
}

function prodBalances(snapshot: ProdSnapshot): AccountBalance[] {
  return snapshot.accounts
    .filter((a) => !a.deleted)
    .map((a) => ({ id: a.id, name: a.name, stored: a.cleared_balance + a.uncleared_balance, fromTransactions: 0 }));
}

const changedTables = (before: Record<string, TableStat>, after: Record<string, TableStat>): string[] =>
  Object.keys(after).filter((t) => before[t]?.fingerprint !== after[t]?.fingerprint);

/** The HTTP source: read what the deployed API serves, plan it for the local schema. */
async function prepareHttp(args: Args, devUserId: string | null): Promise<PreparedCopy> {
  const { apiUrl, configDir } = sourceConfig(process.env);
  const target = await resolveBudget(apiUrl, configDir, args.budget);
  const client = await connectSource(apiUrl, configDir);
  const snapshot = await fetchSnapshot(client, target.id);
  return {
    header: [`production API: ${apiUrl}`, `budget: ${target.name} (${target.id})`],
    sections: [],
    plan: buildPlan(snapshot, { extraMemberIds: devUserId ? [devUserId] : [] }),
    balances: prodBalances(snapshot),
    omissions: [...GAP_TABLES],
    verbatim: false,
  };
}

/** The replica source: read one read-only session, then point its users at local rows. */
async function prepareReplica(
  args: Args,
  config: ReplicaConfig,
  db: pg.PoolClient,
  devUserId: string | null,
): Promise<PreparedCopy> {
  // Fail before reading anything: every local table must be classified, so a
  // table added by a later migration cannot slip past the copy silently.
  assertSchemaClassified(await publicTableNames(db));
  const drift = await localContractDrift(db);
  if (drift.length > 0) {
    throw new Error(`the local schema does not match the copy contract:\n  - ${drift.join('\n  - ')}`);
  }
  assertHostAllowed(config, args.allowRemoteHost);
  const session = await connectReplica(config, { allowPrimary: args.allowPrimary });
  let snapshot;
  try {
    snapshot = await readReplicaSnapshot(session.client, args.budget);
  } finally {
    // The production session ends here, before anything local is written.
    await session.close();
  }

  const remapped = alignUsers(snapshot, await localUsers(db));
  const plan = buildReplicaPlan(remapped.snapshot, { extraMemberIds: devUserId ? [devUserId] : [] });
  // Only the users the plan actually writes can collide on sign-in identity.
  await assertSignInFree(db, plan.users);

  const rowTotal = plan.tables.reduce((n, t) => n + t.rows.length, 0);
  const sections: Section[] = [
    {
      kind: 'table',
      title: 'copied tables, with how each is scoped to the budget',
      columns: ['table', 'scope'],
      rows: COPIED.map((t) => [t.table, t.scope] as const),
    },
    { kind: 'list', title: 'checks this command performed', lines: REPLICA_CHECKS },
  ];
  if (remapped.remapped.length > 0) {
    sections.push({
      kind: 'table',
      title: 'production users matched to an existing local user by e-mail',
      columns: ['production id', 'local id (e-mail)'],
      rows: remapped.remapped.map((u) => [u.from, `${u.to} (${u.email})`] as const),
    });
  }

  return {
    header: [
      `production replica: ${replicaTargetLabel(config)}`,
      `session: READ ONLY + REPEATABLE READ, read-only asserted by the server, ` +
        `in_recovery ${session.inRecovery ? 'true' : 'FALSE (--allow-primary)'}, statement_timeout ${session.statementTimeoutMs}ms`,
      `password: ${config.passwordFile === null ? 'from PROD_REPLICA_URL' : `from ${config.passwordFile}`}`,
      `budget: ${snapshot.budgetName} (${snapshot.budgetId}) revision ${snapshot.budgetRevision}`,
      `read: ${plan.tables.length} tables, ${rowTotal} rows and ${plan.users.length} users in one snapshot; the session was closed before the local write`,
    ],
    sections,
    plan,
    balances: replicaBalances(snapshot),
    omissions: SKIPPED.map((t) => `${t.table}: ${t.reason}`),
    verbatim: true,
  };
}

/** Printed before the write, so the operator sees what guards the session. */
const REPLICA_CHECKS = [
  'one PostgreSQL session in a READ ONLY, REPEATABLE READ transaction; `show transaction_read_only` is asserted back from the server, and `default_transaction_read_only=on` applies to any query outside it',
  'the server reports `pg_is_in_recovery() = true` (a replica) unless --allow-primary is passed',
  'the password comes from the file named above (or from PROD_REPLICA_URL), never from the command line',
  'a host that is not loopback is refused unless --allow-remote-host is passed',
  'statement_timeout bounds every query, so a stale port-forward cannot hang the import',
  'the production session is closed before the local write begins, so the two databases are never written-and-read in one transaction',
  'every local `public` table must be classified by the allowlist (copied or skipped with a reason) before anything is read',
  'a production user is matched to an existing local user by e-mail; a sign-in identity (`google_sub`) already taken by another local user aborts before the first delete',
  'one local transaction replaces the copy; every planned row count, every account balance and (replica copy) every row cell is compared afterwards',
] as const;

async function copy(
  run: PreparedCopy,
  args: Args,
  pool: pg.Pool,
  db: pg.PoolClient,
  localUrl: string,
): Promise<number> {
  for (const line of run.header) console.log(line);
  console.log(`local database: ${localUrl.replace(/:[^:@/]*@/, ':***@')}`);
  for (const section of run.sections) {
    if (section.kind === 'table') printTable(section.title, section.columns, section.rows);
    else printLines(section.title, section.lines);
  }

  const counts = planCounts(run.plan);
  if (run.plan.localMemberIds.length === 0) {
    console.log(`\nno local "${DEV_EMAIL}" user yet: the copy will only be visible to production's members`);
  }

  const before = await tableStats(db, run.plan);
  let written: Record<string, number> = {};
  if (args.dryRun) {
    console.log('\n--dry-run: no local writes');
  } else {
    written = await replaceBudget(pool, run.plan);
  }
  const after = await tableStats(db, run.plan);
  const changed = changedTables(before, after);
  const localBalances = await localAccountBalances(db, run.plan.budgetId);

  const tableNames = Object.keys(after);
  printTable(
    'rows per table (source snapshot → local after)',
    ['table', 'source → local'],
    tableNames.map((t) => [t, `${counts[t] ?? 0} → ${after[t].rows}`] as const),
  );
  printTable('rows written this run', ['table', 'written'], tableNames.map((t) => [t, String(written[t] ?? 0)] as const));

  if (run.plan.drops.length > 0) {
    printTable(
      'references the API could not serve (target row soft-deleted) — nulled / dropped',
      ['table.column', 'nulled → dropped'],
      run.plan.drops.map((d) => [`${d.table}.${d.column}`, `${d.nulled} → ${d.dropped}`] as const),
    );
  }
  if (run.plan.localMemberIds.length > 0) {
    printTable('local member added so this machine can open the copy', ['users.id', 'e-mail'], [
      [run.plan.localMemberIds[0], DEV_EMAIL],
    ]);
  }

  const source = new Map(run.balances.map((b) => [b.id, b]));
  const local = new Map(localBalances.map((b) => [b.id, b]));
  const balanceRows = [...local.values()]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((b) => {
      const p = source.get(b.id);
      const note = b.fromTransactions === b.stored ? '' : ` (txn sum ${brl(b.fromTransactions)})`;
      return [b.name, `${brl(p?.stored ?? 0)} → ${brl(b.stored)}${note}`] as const;
    });
  printTable('per-account balance, BRL (source stored → local stored)', ['account', 'source → local'], balanceRows);

  const sumSource = [...source.values()].reduce((s, b) => s + b.stored, 0);
  const sumLocal = [...local.values()].reduce((s, b) => s + b.stored, 0);
  printTable('totals', ['metric', 'value'], [
    ['accounts (source → local)', `${source.size} → ${local.size}`],
    ['balance sum, BRL (source → local)', `${brl(sumSource)} → ${brl(sumLocal)}`],
    ['tables whose content changed this run', String(changed.length)],
    ['changed table names', changed.join(', ') || '(none — this run was a no-op)'],
  ]);

  printLines(
    args.source === 'replica' ? 'not in this copy, and why (the copy allowlist skips them)' : 'not in this copy, and no API read can supply it (needs the replica source)',
    run.omissions,
  );

  if (args.dryRun) return 0;

  const problems: string[] = [];
  for (const t of tableNames) {
    if ((counts[t] ?? 0) !== after[t].rows) problems.push(`${t}: planned ${counts[t] ?? 0}, local ${after[t].rows}`);
  }
  for (const b of local.values()) {
    const p = source.get(b.id);
    if (!p) problems.push(`${b.name}: present locally, missing from the source`);
    else if (p.stored !== b.stored) problems.push(`${b.name}: balance ${brl(p.stored)} vs local ${brl(b.stored)}`);
  }
  for (const id of source.keys()) if (!local.has(id)) problems.push(`${id}: missing locally`);
  if (run.verbatim) problems.push(...(await planMismatches(db, run.plan)));

  if (problems.length > 0) {
    console.error('\nFAILED checks:');
    for (const p of problems) console.error(`  - ${p}`);
    return 1;
  }
  console.log(
    run.verbatim
      ? '\nOK: the local copy matches the replica snapshot row for row, in every copied table.'
      : '\nOK: local copy matches the production snapshot for every served table and account balance.',
  );
  return 0;
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv);
  const localUrl = process.env.DATABASE_URL || DEFAULT_LOCAL_DB_URL;
  // The replica's own connection is the one target a write must never reach, so
  // it is read here and handed to the check before any pool exists.
  const replica = args.source === 'replica' ? replicaConfig(process.env) : null;
  assertLocalTarget(localUrl, replica === null ? null : replica.target);
  // Written from the resolved fields, not from the URL: a `?options=` (or any
  // other query key) cannot reach the write pool, because pg is never handed a
  // connection string here.
  const local = resolveConnection(localUrl, process.env, 'DATABASE_URL');

  // Two connections: the stats client below stays checked out while the
  // replace transaction takes its own.
  const pool = new pg.Pool({ ...local.client, max: 2 });
  const db = await pool.connect();
  try {
    const devUserId = await findUserIdByEmail(db, DEV_EMAIL);
    const prepared =
      replica === null ? await prepareHttp(args, devUserId) : await prepareReplica(args, replica, db, devUserId);
    return await copy(prepared, args, pool, db, localUrl);
  } finally {
    db.release();
    await pool.end();
  }
}

try {
  process.exit(await main());
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
}
