/**
 * Local write side of the importer: replaces one budget's rows on the local dev
 * database inside a single transaction, in dependency order.
 *
 * Idempotency: the transaction deletes every row the import owns (the budget,
 * the plan's users and connections) child-first, then inserts the plan
 * parent-first. A second run leaves the served content identical, which the
 * caller proves by comparing the before/after fingerprints this module returns.
 *
 * `created_at` / `updated_at` / `added_at`-style columns that the deployed API
 * does not expose are DB defaults: they are regenerated each run and are NOT
 * part of the fingerprint (see `servedColumns`).
 */
import pg from 'pg';

import type { ImportPlan, PreparedTable } from './map';

/** Fixed identifier sets; every name comes from map.ts, never user input. */
interface TableMeta {
  /** Primary-key columns, for deterministic row ordering in fingerprints. */
  pk: string[];
  /** How the table is scoped to the import. */
  scope: 'budget' | 'budget-id' | 'plan-ids';
}

const TABLE_META: Record<string, TableMeta> = {
  users: { pk: ['id'], scope: 'plan-ids' },
  budgets: { pk: ['id'], scope: 'budget-id' },
  budget_members: { pk: ['budget_id', 'user_id'], scope: 'budget' },
  category_groups: { pk: ['id'], scope: 'budget' },
  category_bundles: { pk: ['id'], scope: 'budget' },
  categories: { pk: ['id'], scope: 'budget' },
  connections: { pk: ['id'], scope: 'plan-ids' },
  accounts: { pk: ['id'], scope: 'budget' },
  payees: { pk: ['id'], scope: 'budget' },
  payee_renaming_rules: { pk: ['id'], scope: 'budget' },
  transactions: { pk: ['id'], scope: 'budget' },
  subtransactions: { pk: ['id'], scope: 'budget' },
  connection_transactions: { pk: ['transaction_id', 'provider'], scope: 'budget' },
  txn_repeat_rules: { pk: ['id'], scope: 'budget' },
  category_targets: { pk: ['id'], scope: 'budget' },
  assignments: { pk: ['id'], scope: 'budget' },
  month_notes: { pk: ['budget_id', 'month'], scope: 'budget' },
  category_notes: { pk: ['budget_id', 'category_id', 'month'], scope: 'budget' },
};

/** Child-first, for the delete pass. */
const DELETE_ORDER = [
  'category_notes',
  'month_notes',
  'assignments',
  'category_targets',
  'txn_repeat_rules',
  'connection_transactions',
  'subtransactions',
  'transactions',
  'payee_renaming_rules',
  'payees',
  'accounts',
  'connections',
  'categories',
  'category_bundles',
  'category_groups',
  'budget_members',
  'budgets',
  'users',
] as const;

/** Parent-first, for the insert pass (`users` comes from `plan.users`). */
const INSERT_ORDER = [
  'budgets',
  'budget_members',
  'category_groups',
  'category_bundles',
  'categories',
  'connections',
  'accounts',
  'payees',
  'payee_renaming_rules',
  // Before `transactions`: transactions.repeat_rule_id references it.
  'txn_repeat_rules',
  'transactions',
  'subtransactions',
  'connection_transactions',
  'category_targets',
  'assignments',
  'month_notes',
  'category_notes',
] as const;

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
export function tableRows(plan: ImportPlan): Record<string, ReadonlyArray<Readonly<Record<string, unknown>>>> {
  const out: Record<string, ReadonlyArray<Readonly<Record<string, unknown>>>> = { users: plan.users };
  for (const t of plan.tables) out[t.table] = t.rows;
  return out;
}

function scopePredicate(table: string, plan: ImportPlan, rows: ReadonlyArray<Readonly<Record<string, unknown>>>): { sql: string; params: unknown[] } {
  const meta = TABLE_META[table];
  if (meta.scope === 'budget') return { sql: 'budget_id = $1', params: [plan.budgetId] };
  if (meta.scope === 'budget-id') return { sql: 'id = $1', params: [plan.budgetId] };
  const ids = rows.map((r) => r.id).filter((id): id is string => typeof id === 'string');
  return { sql: 'id = ANY($1::uuid[])', params: [ids] };
}

/**
 * A counter, not content: `budgets.revision` is bumped by ANY write to the
 * budget's data (migration 0033), including a concurrent writer on a shared
 * dev database, so comparing it would report someone else's writes as ours.
 * The value is still restored on insert; it is just not an identity check.
 */
const VOLATILE_COLUMNS: Record<string, true> = { revision: true };

/** Columns the deployed API serves (the plan's keys, minus the volatile ones); `*` when nothing is planned. */
function servedColumns(rows: ReadonlyArray<Readonly<Record<string, unknown>>>): string {
  if (rows.length === 0) return '*';
  const columns = Object.keys(rows[0]).filter((c) => !VOLATILE_COLUMNS[c]);
  return columns.map((c) => `"${c}"`).join(', ');
}

async function scopeFingerprint(
  client: pg.PoolClient,
  table: string,
  plan: ImportPlan,
  rows: ReadonlyArray<Readonly<Record<string, unknown>>>,
): Promise<TableStat> {
  const meta = TABLE_META[table];
  const scope = scopePredicate(table, plan, rows);
  const cols = servedColumns(rows);
  const order = meta.pk.map((c) => `x."${c}"`).join(', ');
  const result = await client.query(
    `SELECT count(*)::int AS n,
            md5(coalesce(string_agg(row_to_json(x)::text, '|' ORDER BY ${order}), '')) AS fp
       FROM (SELECT ${cols} FROM public.${table} WHERE ${scope.sql}) x`,
    scope.params,
  );
  const row = result.rows[0] as { n: number; fp: string };
  return { rows: row.n, fingerprint: row.fp };
}

/** Rows + content fingerprint for every table of the plan, on the local database. */
export async function tableStats(client: pg.PoolClient, plan: ImportPlan): Promise<Record<string, TableStat>> {
  const rows = tableRows(plan);
  const out: Record<string, TableStat> = {};
  for (const table of Object.keys(TABLE_META)) {
    out[table] = await scopeFingerprint(client, table, plan, rows[table] ?? []);
  }
  return out;
}

async function deleteScoped(client: pg.PoolClient, plan: ImportPlan, rows: Record<string, ReadonlyArray<Readonly<Record<string, unknown>>>>): Promise<void> {
  // Break the accounts<->payees cycle before either side is deleted.
  await client.query('UPDATE public.accounts SET transfer_payee_id = NULL WHERE budget_id = $1', [plan.budgetId]);
  await client.query('UPDATE public.payees SET transfer_account_id = NULL WHERE budget_id = $1', [plan.budgetId]);
  for (const table of DELETE_ORDER) {
    const scope = scopePredicate(table, plan, rows[table] ?? []);
    await client.query(`DELETE FROM public.${table} WHERE ${scope.sql}`, scope.params);
  }
}

async function insertRows(
  client: pg.PoolClient,
  table: string,
  rows: ReadonlyArray<Readonly<Record<string, unknown>>>,
): Promise<number> {
  if (rows.length === 0) return 0;
  const cycle = CYCLE_COLUMNS[table] ?? [];
  const columns = Object.keys(rows[0]).filter((c) => !cycle.includes(c));
  const colList = columns.map((c) => `"${c}"`).join(', ');
  let written = 0;
  for (let start = 0; start < rows.length; start += INSERT_CHUNK_ROWS) {
    const chunk = rows.slice(start, start + INSERT_CHUNK_ROWS);
    const params: unknown[] = [];
    const tuples = chunk.map((row) => {
      const placeholders = columns.map((c) => {
        params.push(row[c]);
        return `$${params.length}`;
      });
      return `(${placeholders.join(', ')})`;
    });
    await client.query(`INSERT INTO public.${table} (${colList}) VALUES ${tuples.join(', ')}`, params);
    written += chunk.length;
  }
  return written;
}

async function fixupCycleColumns(
  client: pg.PoolClient,
  table: string,
  rows: ReadonlyArray<Readonly<Record<string, unknown>>>,
): Promise<void> {
  for (const column of CYCLE_COLUMNS[table] ?? []) {
    for (const row of rows) {
      const value = row[column];
      if (value == null) continue;
      await client.query(`UPDATE public.${table} SET "${column}" = $1 WHERE id = $2`, [value, row.id]);
    }
  }
}

/**
 * Replace one budget's rows on the local database in a single transaction.
 * Returns rows written per table.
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
    written.users = await insertRows(client, 'users', plan.users);
    for (const table of INSERT_ORDER) {
      written[table] = await insertRows(client, table, rows[table] ?? []);
    }
    for (const table of Object.keys(CYCLE_COLUMNS)) await fixupCycleColumns(client, table, rows[table] ?? []);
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

export interface AccountBalance {
  id: string;
  name: string;
  /** Cleared + uncleared, in milliunits, as stored on the account row (production's number). */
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

/** Total rows the plan will write, per table (production's count). */
export function planCounts(plan: ImportPlan): Record<string, number> {
  const out: Record<string, number> = { users: plan.users.length };
  for (const t of plan.tables) out[t.table] = t.rows.length;
  return out;
}

export type { PreparedTable };
