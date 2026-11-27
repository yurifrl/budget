/**
 * `task import:prod` — copy one production budget (and the users it needs) into
 * the local dev database, so real numbers can be debugged locally.
 *
 *   BUDGET_API_URL=https://budget-api.syscd.live \
 *   DATABASE_URL=postgres://postgres:postgres@127.0.0.1:55432/budgetnew_dev \
 *   bun scripts/import-prod/index.ts --budget Casa
 *
 * Read side: only the deployed HTTP API, as the stored CLI credential
 * (`~/.config/budget/credentials.json`), never a database and never 1Password.
 * Write side: the local `DATABASE_URL` only — production is never written.
 *
 * Sections the deployed API cannot serve are named in `GAP_TABLES` and left
 * out; a second source (a read-replica dump) can be plugged in later by adding
 * a reader that fills the same `ProdSnapshot` fields, without touching map/sink.
 */
import pg from 'pg';

import { budgetList } from '@shared/contracts/budget';

import { buildPlan } from './map';
import {
  localAccountBalances,
  planCounts,
  replaceBudget,
  tableStats,
  type AccountBalance,
  type TableStat,
} from './sink';
import { connectSource, fetchSnapshot, sourceConfig, type ProdSnapshot } from './source';

/**
 * Tables / fields of the budget domain the deployed API does NOT expose, so the
 * local copy lacks them. Each is a soft-deleted or provider-internal row the
 * read endpoints filter out (`deleted = false`) or never project.
 */
export const GAP_TABLES = [
  'transactions (soft-deleted / removed rows — every read filters NOT deleted)',
  'subtransactions (soft-deleted split legs)',
  'accounts (soft-deleted accounts)',
  'categories (soft-deleted categories)',
  'category_groups (soft-deleted groups)',
  'payees (soft-deleted payees, incl. retired "Transfer : <account> (deleted …)" payees)',
  'txn_repeat_rules (soft-deleted repeat rules)',
  'month_notes (soft-deleted month notes)',
  'category_notes (a note held only against a month with no other data: months are enumerated from assignments/notes/transactions/repeat-rule dates)',
  'transfer_links / transfer_marks / transfer_hints (auto-transfer matcher state)',
  'categorize_attempts / categorize_decisions / categorize_run_progress / categorize_settings / category_suggestions (categorize engine state)',
  'connection_transactions (raw imported bank rows: raw_payload, bank_text, blocked, import_key)',
  'connection_events (provider sync events: payload, error)',
  'connection_credentials / connection_account_backfill / poll_state (provider plumbing)',
  'connections.next_poll_at / poll_failures / key_client_id / paused_from (not on the wire)',
  'payee_locations (geo payee history)',
  'payee_renaming_rules (the legacy mirror columns and read-time "column rule" are not projected; seq is DB-generated)',
  'scheduled_transactions / scheduled_subtransactions (not materialized; only their derived `upcoming` occurrences are served, and those ARE copied)',
  'jev_keys (server-side API keys, not budget data)',
  'rename_rule_applies / rename_rule_apply_rows (apply audit trail)',
  'budgets.date_format / currency_format / last_modified_on (the switcher query omits them)',
] as const;

const DEFAULT_LOCAL_DB_URL = 'postgres://postgres:postgres@127.0.0.1:55432/budgetnew_dev';

interface Args {
  budget: string;
  dryRun: boolean;
}

function parseArgs(argv: string[]): Args {
  const rest = argv.slice(2);
  const budgetIdx = rest.indexOf('--budget');
  const budget = budgetIdx >= 0 ? (rest[budgetIdx + 1] ?? '') : '';
  if (!budget) throw new Error('usage: import-prod --budget <budgetId|budgetName> [--dry-run]');
  return { budget, dryRun: rest.includes('--dry-run') };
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

async function main(): Promise<number> {
  const args = parseArgs(process.argv);
  const { apiUrl, configDir } = sourceConfig(process.env);
  const localUrl = process.env.DATABASE_URL || DEFAULT_LOCAL_DB_URL;

  console.log(`production API: ${apiUrl}`);
  console.log(`local database: ${localUrl.replace(/:[^:@/]*@/, ':***@')}`);

  const target = await resolveBudget(apiUrl, configDir, args.budget);
  console.log(`budget: ${target.name} (${target.id})`);

  const client = await connectSource(apiUrl, configDir);
  const snapshot = await fetchSnapshot(client, target.id);
  const plan = buildPlan(snapshot);
  const counts = planCounts(plan);

  // Two connections: the stats client below stays checked out while the
  // replace transaction takes its own.
  const pool = new pg.Pool({ connectionString: localUrl, max: 2 });
  const db = await pool.connect();
  try {
    const before = await tableStats(db, plan);
    let written: Record<string, number> = {};
    if (args.dryRun) {
      console.log('\n--dry-run: no local writes');
    } else {
      written = await replaceBudget(pool, plan);
    }
    const after = await tableStats(db, plan);
    const changed = changedTables(before, after);
    const localBalances = await localAccountBalances(db, target.id);

    const tableNames = Object.keys(after);
    printTable(
      'rows per table (production snapshot → local after)',
      ['table', 'prod → local'],
      tableNames.map((t) => [t, `${counts[t] ?? 0} → ${after[t].rows}`] as const),
    );
    printTable('rows written this run', ['table', 'written'], tableNames.map((t) => [t, String(written[t] ?? 0)] as const));

    if (plan.drops.length > 0) {
      printTable(
        'references the API could not serve (target row soft-deleted) — nulled / dropped',
        ['table.column', 'nulled → dropped'],
        plan.drops.map((d) => [`${d.table}.${d.column}`, `${d.nulled} → ${d.dropped}`] as const),
      );
    }

    const prod = new Map(prodBalances(snapshot).map((b) => [b.id, b]));
    const local = new Map(localBalances.map((b) => [b.id, b]));
    const balanceRows = [...local.values()]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((b) => {
        const p = prod.get(b.id);
        const note = b.fromTransactions === b.stored ? '' : ` (txn sum ${brl(b.fromTransactions)})`;
        return [b.name, `${brl(p?.stored ?? 0)} → ${brl(b.stored)}${note}`] as const;
      });
    printTable('per-account balance, BRL (production stored → local stored)', ['account', 'prod → local'], balanceRows);

    const sumProd = [...prod.values()].reduce((s, b) => s + b.stored, 0);
    const sumLocal = [...local.values()].reduce((s, b) => s + b.stored, 0);
    printTable('totals', ['metric', 'value'], [
      ['accounts (prod → local)', `${prod.size} → ${local.size}`],
      ['balance sum, BRL (prod → local)', `${brl(sumProd)} → ${brl(sumLocal)}`],
      ['tables whose content changed this run', String(changed.length)],
      ['changed table names', changed.join(', ') || '(none — this run was a no-op)'],
    ]);

    if (args.dryRun) return 0;

    const problems: string[] = [];
    for (const t of tableNames) {
      if ((counts[t] ?? 0) !== after[t].rows) problems.push(`${t}: planned ${counts[t] ?? 0}, local ${after[t].rows}`);
    }
    for (const b of local.values()) {
      const p = prod.get(b.id);
      if (!p) problems.push(`${b.name}: present locally, missing from production`);
      else if (p.stored !== b.stored) problems.push(`${b.name}: balance ${brl(p.stored)} vs local ${brl(b.stored)}`);
    }
    for (const id of prod.keys()) if (!local.has(id)) problems.push(`${id}: missing locally`);

    if (problems.length > 0) {
      console.error('\nFAILED checks:');
      for (const p of problems) console.error(`  - ${p}`);
      return 1;
    }
    console.log('\nOK: local copy matches the production snapshot for every served table and account balance.');
    return 0;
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
