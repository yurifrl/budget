/**
 * Connections→budget transaction sync engine (v1.1 Phase 4).
 *
 * Pulls transactions for every budget account linked to one connection
 (`accounts.connection_id` + `external_account_id`), stores the
 * adapters' signed milliunit amounts as they are (each adapter converts its
 * provider's unit once, at its own boundary), and
 * persists them through the budget `transactions` table with an import ledger
 * in `connection_transactions` (`import_id` = `<provider>:<external txn id>`,
 * idempotent across re-pulls).
 *
 * Engine-owned rows (date/amount/memo/payee) are compared against the stored
 * payload: untouched rows follow upstream edits, user-modified rows are
 * blocked and left authoritative, upstream-deleted rows are tombstoned unless
 * blocked. A row belongs to the bank account it came from, wherever the
 * person moved it: see `listSweepRows`. All writes of one account batch commit in a single server-side
 * transaction, so a partial failure cannot leave balance caches half-moved.
 * Each row runs under its own SAVEPOINT: an unexpected per-row error rolls
 * back that row only (counted in `failed`). Bank-id identity is per budget:
 * a bank id already imported in the same budget (deleted, or into another
 * account of that budget) is skipped and counted, never inserted twice, so
 * re-running a sync is always a no-op. Budgets are isolated: every budget
 * whose account links the upstream account imports its own copy.
 *
 * Every write into budget's tables (payees, imported rows, refreshes,
 * tombstones, balance deltas, card-payment pairing) goes through budget's
 * `ledger` API (src/budget/ledger.ts, via the budget barrel, loaded per run:
 * budget's modules import this feature's barrel, so a static import back would
 * be a cycle that breaks whichever side loads first). The shadow
 * table `connection_transactions` is this feature's own.
 */

import { pool, type Queryable } from '../core/db';
import { HttpError } from '../core/validate';
import { getConnectionByUser, setConnectionInstitution, withLinkedBy, type ConnectionRow, type ConnectionWithLinker } from './store';
import { ALL_HISTORY_DAYS, effectiveSyncWindowDays, getSyncWindowDays } from './settings';
import type { AccountIdentity } from '@shared/domain/bank-identity';
import { SYSTEM_RECONCILIATION_PAYEE } from '@shared/domain/category-needs';
import { AggregatorError } from './errors';
import type { AggregatedTransaction, BankAggregator, TransactionPull } from './types';
import { holderOf, holderOfPull, pendingSql, providerBankFields, providerTables, saveAccountIdentity, saveProviderRowsEach, settleSides, type TypedRow } from './provider-rows';
import { paidInstallmentCheck, PAID_INSTALLMENT_REASON } from './installments';
import { comesInFor, pairOff, takeOverBooked, takeOverNewIds } from './reconnected';

/** Counts reported to the caller. */
export interface SyncResult {
  added: number;
  updated: number;
  deleted: number;
  /** Rows skipped because they were user-modified or not engine-owned. */
  blocked: number;
  /** Engine-owned rows already matching upstream — the idempotent no-ops. */
  duplicates: number;
  /** Bank ids imported before and since deleted by the user (or by a sync before budget-2qhi): they stay deleted. */
  skipped_deleted: number;
  /** Bank ids already imported into another account of the same budget (e.g. an unlinked one): they stay there. */
  skipped_other_account: number;
  /** Where the `skipped_other_account` rows live (always accounts of the same budget). */
  skipped_accounts: SkippedAccount[];
  /** PENDING card installments already imported as POSTED (Itaú's copy after an early payment): not imported. */
  skipped_paid_installment: number;
  /** New rows imported although an old one of the same day and amount may be the same payment (a bank connected again). */
  possible_doubles: number;
  /** Rows kept although the bank did not send them, because it sent none at all (job log): see the sweep. */
  kept_empty_answer: number;
  /** Rows kept although this answer lacks them: they go when one at least a day after the first lacks them too. */
  kept_missing: number;
  /** Rows the sync had deleted and the bank sent again: back as they were. */
  restored: number;
  /** Rows that failed unexpectedly; each rolled back alone, the rest committed. */
  failed: number;
  /** The first failures (capped at MAX_RECORDED_FAILURES), for the job log. Not user-facing. */
  failures: SyncFailure[];
}

export interface SkippedAccount {
  account_id: string;
  name: string;
  count: number;
}

export interface SyncFailure {
  external_id: string;
  reason: string;
}

const MAX_RECORDED_FAILURES = 20;
const MAX_REASON_LENGTH = 300;

export const emptySyncResult = (): SyncResult => ({
  added: 0,
  updated: 0,
  deleted: 0,
  blocked: 0,
  duplicates: 0,
  skipped_deleted: 0,
  skipped_other_account: 0,
  skipped_accounts: [],
  skipped_paid_installment: 0,
  possible_doubles: 0,
  kept_empty_answer: 0,
  kept_missing: 0,
  restored: 0,
  failed: 0,
  failures: [],
});

/** Where a bank id was imported before in this budget, whatever its state. */
interface PriorImport {
  transaction_id: string;
  account_id: string;
  account_name: string;
  deleted: boolean;
  /** The amount the bank sent when a sync last stored the row, milliunits. */
  synced_amount: number | null;
}

/**
 * The row a bank id was imported as in this budget, in any of its accounts,
 * deleted or not (the shadow key is unique per budget). Other budgets are
 * never looked at: each imports its own copy.
 */
async function findImportedBankId(
  pg: Queryable,
  budgetId: string,
  provider: string,
  externalId: string,
): Promise<PriorImport | undefined> {
  // Two lookups by key, never one join: this runs once per row, and with statistics taken while the tables were still empty
  // the planner joined from the wrong end, reading every row imported so far each time.
  const shadow = await pg.query<Pick<PriorImport, 'transaction_id' | 'synced_amount'>>(
    `SELECT transaction_id, synced_amount::float8 AS synced_amount FROM public.connection_transactions
     WHERE budget_id = $1 AND provider = $2 AND external_transaction_id = $3`,
    [budgetId, provider, externalId],
  );
  if (!shadow.rows[0]) return undefined;
  const found = await pg.query<Omit<PriorImport, 'synced_amount'>>(
    `SELECT t.id AS transaction_id, t.account_id, ac.name AS account_name, t.deleted
     FROM public.transactions t JOIN public.accounts ac ON ac.id = t.account_id
     WHERE t.id = $1`,
    [shadow.rows[0].transaction_id],
  );
  return found.rows[0] && { ...found.rows[0], synced_amount: shadow.rows[0].synced_amount };
}

/**
 * Count a bank id that is already imported in this budget. Deleted wins (it
 * stays deleted); a live row in another account of the budget stays there; a
 * live row in this account that the import-id lookup missed is left alone
 * (blocked).
 */
function recordSkip(result: SyncResult, prior: PriorImport, acc: LinkedAccountRow): void {
  if (prior.deleted) {
    result.skipped_deleted += 1;
    return;
  }
  if (prior.account_id === acc.id) {
    result.blocked += 1;
    return;
  }
  result.skipped_other_account += 1;
  const entry = result.skipped_accounts.find((a) => a.account_id === prior.account_id);
  if (entry) entry.count += 1;
  else
    result.skipped_accounts.push({ account_id: prior.account_id, name: prior.account_name, count: 1 });
}

function recordFailure(result: SyncResult, externalId: string, err: unknown): void {
  result.failed += 1;
  const reason = (err instanceof Error ? err.message : String(err)).slice(0, MAX_REASON_LENGTH);
  if (result.failures.length < MAX_RECORDED_FAILURES) result.failures.push({ external_id: externalId, reason });
  console.warn(`Connections sync: bank transaction ${externalId} failed to import: ${reason}`);
}

/** Fields the sync engine owns, as stored in `synced_*`. */
interface OwnedPayload {
  date: string;
  /** Signed milliunits. */
  amount: number;
  memo: string;
  payee: string;
}

interface LinkedAccountRow {
  /** The budget account id (accounts row is the link itself). */
  id: string;
  budget_id: string;
  external_account_id: string;
  /** ISO 4217 code; null until set by the user or adopted from the provider. */
  currency: string | null;
}

const ISO_4217 = /^[A-Z]{3}$/;

/**
 * Provider currency per upstream account id, fetched only when some linked
 * account has no currency yet (G1). Best-effort: a provider failure, timeout
 * or adapter without account listing yields an empty map and the sync goes
 * on — currency never blocks importing transactions.
 */
async function upstreamCurrencies(
  aggregator: BankAggregator,
  externalItemId: string,
  linked: readonly LinkedAccountRow[],
  timeoutMs: number,
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!linked.some((a) => a.currency == null)) return out;
  try {
    const accounts = await withTimeout(
      aggregator.listExternalAccounts(externalItemId),
      timeoutMs,
      `upstream listExternalAccounts(${externalItemId})`,
    );
    for (const account of accounts) {
      const code = account.currencyCode?.trim().toUpperCase();
      if (code && ISO_4217.test(code)) out.set(account.externalId, code);
    }
  } catch {
    /* best-effort: the next sync tries again */
  }
  return out;
}

/**
 * Who holds each upstream account, by upstream account id. Best-effort like the currency: identity never blocks importing
 * transactions. Read on every sync, because the bank may correct it.
 */
async function upstreamIdentities(aggregator: BankAggregator, externalItemId: string, timeoutMs: number): Promise<Map<string, AccountIdentity>> {
  if (!aggregator.listAccountIdentities) return new Map();
  try {
    const accounts = await withTimeout(
      aggregator.listAccountIdentities(externalItemId),
      timeoutMs,
      `upstream listAccountIdentities(${externalItemId})`,
    );
    return new Map(accounts.map((account) => [account.externalId, account.identity]));
  } catch {
    return new Map();
  }
}

/**
 * Write the typed copy of what the bank said (identity, the provider's tables) in its own savepoint: it is never a reason to
 * lose the transaction it describes. The next sync or the backfill writes it again.
 */
async function bestEffort(pg: Queryable, what: string, write: () => Promise<unknown>): Promise<void> {
  await pg.query('SAVEPOINT typed_copy');
  try {
    await write();
  } catch (err) {
    await pg.query('ROLLBACK TO SAVEPOINT typed_copy');
    console.warn(`Connections sync: ${what} not stored: ${err instanceof Error ? err.message : String(err)}`);
  }
  await pg.query('RELEASE SAVEPOINT typed_copy');
}

interface ExistingTxnRow {
  id: string;
  date: string;
  /** Signed milliunits (bigint → string). */
  amount: number;
  memo: string | null;
  cleared: 'cleared' | 'uncleared' | 'reconciled';
  payee_name: string | null;
  payee_id: string | null;
  shadow_blocked: boolean | null;
  /** What the last sync wrote; null for a row without a shadow. A null inside was never written: it equals no row. */
  shadow_synced: { [K in keyof OwnedPayload]: OwnedPayload[K] | null } | null;
  /** The bank text of the last pull, '' when that sent none; null when the bank has sent nothing since texts are recorded. */
  shadow_bank_text: string | null;
  /** The name the row was imported under (the bank's text). */
  import_payee_name: string | null;
}

/** Whether the bank's text of a stored row is the one it was stored under, and whether its date and amount are too (`all`). */
function sameAsStored(existing: ExistingTxnRow, txn: AggregatedTransaction): { textKept: boolean; all: boolean } {
  const bankText = txn.description.trim();
  const storedText = existing.shadow_bank_text;
  const textKept = bankText !== '' && (existing.import_payee_name === bankText || storedText === null || storedText === bankText);
  return { textKept, all: textKept && existing.date === txn.date.slice(0, 10) && Number(existing.amount) === txn.amount };
}

const today = (): string => new Date().toISOString().slice(0, 10);

const isoDaysAgo = (days: number): string =>
  new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);

/**
 * Lower bound of a pull, in ISO date order. The configured window caps every
 * pull (lookback), not just the first one; All history (0) adds no floor.
 * The watermark overlaps by one day so same-day upstream edits are re-checked.
 */
export function pullFrom(watermark: Date | null, windowDays: number): string | null {
  const overlap =
    watermark == null
      ? null
      : new Date(watermark.getTime() - 86_400_000).toISOString().slice(0, 10);
  if (windowDays === ALL_HISTORY_DAYS) return overlap;
  const floor = isoDaysAgo(windowDays);
  if (overlap == null) return floor;
  return overlap > floor ? overlap : floor;
}

const payloadFromRow = (row: { date: string; amount: number; memo: string | null; payee_name: string | null }): OwnedPayload => ({
  date: row.date,
  amount: Number(row.amount),
  memo: row.memo ?? '',
  payee: row.payee_name ?? '',
});

const samePayload = (a: OwnedPayload, b: NonNullable<ExistingTxnRow['shadow_synced']>): boolean =>
  a.date === b.date && a.amount === b.amount && a.memo === b.memo && a.payee === b.payee;

/**
 * Per-account balance delta accumulators, in MILLIUNITS (the adapters already
 * hand amounts over in milliunits), bucketed by the row's current cleared
 * state so refreshed amounts move the right cached balance.
 */
interface AccountDeltas {
  cleared_delta: number;
  uncleared_delta: number;
}

/** A row the sweep may remove when the pull does not have it. */
interface SweepRow {
  id: string;
  account_id: string;
  external_transaction_id: string;
  date: string;
  amount: number;
  memo: string | null;
  payee_name: string | null;
  shadow_synced: ExistingTxnRow['shadow_synced'];
  /** The bank had not booked it yet. */
  pending: boolean;
  /** An answer at least MISSING_DAYS ago lacked it already, and none since had it. */
  overdue: boolean;
}

/** The live rows among these bank ids that are stored as pending, wherever they are now. */
async function listPendingByBankId(
  pg: Queryable,
  bank: { provider: string; budgetId: string },
  externalIds: readonly string[],
): Promise<{ id: string; external_id: string; synced_amount: number | null }[]> {
  const tables = providerTables(bank.provider);
  if (!tables || externalIds.length === 0) return [];
  const { rows } = await pg.query<{ id: string; external_id: string; synced_amount: number | null }>(
    `SELECT s.transaction_id AS id, s.external_transaction_id AS external_id, s.synced_amount::float8 AS synced_amount
       FROM public.connection_transactions s
       JOIN public.${tables.transactions} p ON p.transaction_id = s.transaction_id AND ${pendingSql(bank.provider, 'p')}
       JOIN public.transactions t ON t.id = s.transaction_id AND NOT t.deleted
      WHERE s.budget_id = $1 AND s.provider = $2 AND s.external_transaction_id = ANY($3::text[])`,
    [bank.budgetId, bank.provider, externalIds],
  );
  return rows;
}

/** A row goes when two complete answers, the second one at least this many days after the first, lack it. */
const MISSING_DAYS = 1;

/**
 * The untouched rows of the window that a pull of `acc`'s bank account may remove: the ones that came from that bank account,
 * whatever account of the budget the person moved them to. The pull says nothing about any other row in `acc`.
 * A provider without tables of its own does not say where a row came from: there it is the account the row is in.
 */
async function listSweepRows(pg: Queryable, provider: string, acc: LinkedAccountRow, from: string, to: string): Promise<SweepRow[]> {
  const tables = providerTables(provider);
  const { rows } = await pg.query<SweepRow>(
    `SELECT t.id, t.account_id, s.external_transaction_id, t.date::text AS date, t.amount, t.memo, payee.name AS payee_name,
            jsonb_build_object('date', s.synced_date, 'amount', s.synced_amount, 'memo', s.synced_memo, 'payee', s.synced_payee_name) AS shadow_synced,
            ${pendingSql(provider, 'p')} AS pending,
            COALESCE(s.missing_since <= now() - make_interval(days => ${MISSING_DAYS}), false) AS overdue
       FROM public.transactions t
       JOIN public.connection_transactions s ON s.transaction_id = t.id
       JOIN public.accounts a ON a.id = t.account_id
       LEFT JOIN public.payees payee ON payee.id = t.payee_id
       ${tables ? `JOIN public.${tables.transactions} p ON p.transaction_id = t.id AND p.${tables.account} = $6` : ''}
      WHERE t.budget_id = $1 AND s.provider = $2 AND NOT t.deleted AND NOT s.blocked AND t.cleared <> 'reconciled'
        AND (t.date >= $4 OR (s.missing_since IS NOT NULL AND t.date >= $4::date - ${STILL_THERE_DAYS})) AND t.date <= $5
        AND (t.account_id = $3 ${tables ? 'OR NOT a.closed' : ''})
      ORDER BY t.date, t.id`,
    [acc.budget_id, provider, acc.id, from, to, ...(tables ? [acc.external_account_id] : [])],
  );
  return rows;
}

const deltasOf = (all: Map<string, AccountDeltas>, accountId: string): AccountDeltas => {
  const deltas = all.get(accountId) ?? { cleared_delta: 0, uncleared_delta: 0 };
  all.set(accountId, deltas);
  return deltas;
};

/** Upper bound for one account's whole upstream pull (all pages). */
export const UPSTREAM_TIMEOUT_MS = 90_000;
/** Re-snapshot attempts when another sync commits between our fetch and our write. */
const MAX_RACE_ATTEMPTS = 3;

/** Reject when `promise` has not settled within `ms` (the pull itself is abandoned, not aborted). */
async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new HttpError(504, `${label} timed out after ${ms}ms`)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** Per-connection in-process single-flight: syncs of one connection run one after another. */
const tails = new Map<string, Promise<unknown>>();
async function serialized<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = tails.get(key) ?? Promise.resolve();
  const run = prev.catch(() => undefined).then(fn);
  const tail = run.catch(() => undefined);
  tails.set(key, tail);
  try {
    return await run;
  } finally {
    if (tails.get(key) === tail) tails.delete(key);
  }
}

interface FetchedAccount {
  acc: LinkedAccountRow;
  transactions: AggregatedTransaction[];
  /** Bank ids of every row the bank showed, also outside the period (`STILL_THERE_DAYS`): none of them is withdrawn. */
  stillThere: ReadonlySet<string>;
  /** Those rows, and the first day they were asked for (null: all days). */
  shown: readonly AggregatedTransaction[];
  shownFrom: string | null;
  /** True only when upstream reported the swept window [sweepFrom, to] fully paginated. */
  complete: boolean;
  /** Lower bound of the tombstone sweep: exactly what the window pull covered. */
  sweepFrom: string;
  /** The pull of the swept window had no row at all. */
  empty: boolean;
  /** History-import resume point to store; null = clear it (done); undefined = leave as is. */
  backfill: BackfillPoint | null | undefined;
}

// ---- pull modes ------------------------------------------------------------
//
// full:   first sync of an account (nothing imported into it yet) or Re-import
//         history. Pages until the provider has nothing older or the sync
//         window starts, up to FULL_IMPORT_MAX_ROWS rows. Hitting the cap
//         stores a resume point (connection_account_backfill).
// resume: an account with a stored resume point: a daily pull, plus the next
//         older pages from the resume point (again up to the cap) until done.
// daily:  every other sync (poller, webhook, Sync now): only the last
//         DAILY_SYNC_DAYS days, re-pulled whole so pending→posted changes and
//         late rows are caught. The sweep covers only that window.

export type PullMode = 'full' | 'resume' | 'daily';

/** Days a daily (regular) sync re-pulls, ending today. */
export const DAILY_SYNC_DAYS = 30;
/**
 * Safety cap on rows one history pull collects per account per sync (whole
 * provider pages, so it can overshoot by one page). Past it, the pull stops,
 * stores where it got to and the next syncs continue from there.
 */
export const FULL_IMPORT_MAX_ROWS = 10_000;
/** Upper bound for one account's history pull (all pages; the job heartbeats meanwhile). */
export const FULL_IMPORT_TIMEOUT_MS = 10 * 60_000;

/** Where a capped history import continues (one row per account in connection_account_backfill). */
export interface BackfillPoint {
  cursor: string | null;
  /** Oldest date reached (YYYY-MM-DD), the inclusive upper bound still to import. */
  before_date: string;
  rows_pulled: number;
}

/** Lower bound of a daily pull: the last DAILY_SYNC_DAYS days, never past the sync window. */
export function dailyPullFrom(windowDays: number): string {
  const daily = isoDaysAgo(DAILY_SYNC_DAYS);
  const windowFloor = pullFrom(null, windowDays);
  return windowFloor != null && windowFloor > daily ? windowFloor : daily;
}

/**
 * How many days before its period a pull also looks, and every day after it (budget-4dhh): only to see that the bank still has
 * a row. A bank may date a payment earlier or later, and then it is outside the period while the stored row is still inside.
 * Nothing from these days is imported or changed.
 */
export const STILL_THERE_DAYS = 30;

/**
 * Where the daily pull of a bank account starts: `dailyFrom`, or earlier when the newest row the budget has of it, wherever that is
 * now and whatever became of it, is older than that, as after its account was closed (budget-vmnr) or the bank did not answer.
 * Then DAILY_SYNC_DAYS before that row, but
 *  - never before the oldest one: an account linked to another bank account starts with the last days only, and older rows would
 *    change a balance the person has checked;
 *  - only after the newest row the account got from elsewhere since (a file, by hand, a reconcile, another bank account): the
 *    person filled the gap up to there, and the bank would bring the same payments again. The row that closing books is none.
 *    Nor is a file's or a hand-entered row of the usual days: it says nothing about the time before, as when the person reopens
 *    the account and adds a payment before the next sync. A reconciled one does: the balance was checked.
 * A row counts with the day it came when the bank dates it later (a card instalment months ahead).
 */
async function gapFrom(pg: Queryable, provider: string, acc: LinkedAccountRow, dailyFrom: string, windowFrom: string | null): Promise<string> {
  const tables = providerTables(provider);
  const { rows } = await pg.query<{ from: string }>(
    `WITH known AS (
       SELECT s.transaction_id, COALESCE(s.synced_date, t.date)::date AS day, COALESCE(s.raw_received_at, t.created_at)::date AS came
         FROM public.connection_transactions s
         JOIN public.transactions t ON t.id = s.transaction_id
         ${tables ? `JOIN public.${tables.transactions} p ON p.transaction_id = s.transaction_id` : ''}
        WHERE s.budget_id = $1 AND s.provider = $2 AND ${tables ? `p.${tables.account}` : 't.account_id'} = $3
     ), bank AS (SELECT min(day) AS oldest, max(LEAST(day, came)) AS newest FROM known),
     filled AS (
       SELECT max(t.date) AS day FROM public.transactions t LEFT JOIN public.payees payee ON payee.id = t.payee_id
        WHERE t.account_id = $6 AND NOT t.deleted AND NOT t.upcoming AND t.date > (SELECT newest FROM bank) AND t.date <= current_date
          AND NOT (payee.name IS NOT DISTINCT FROM $7 AND t.cleared = 'cleared')
          AND NOT EXISTS (SELECT 1 FROM known WHERE known.transaction_id = t.id)
          AND (t.date < $5::date OR t.cleared = 'reconciled' OR EXISTS (SELECT 1 FROM public.connection_transactions s WHERE s.transaction_id = t.id)))
     SELECT LEAST($5::date, GREATEST(newest - ${DAILY_SYNC_DAYS}, oldest, $4::date, (SELECT day + 1 FROM filled)))::text AS from
       FROM bank WHERE newest < $5::date`,
    [acc.budget_id, provider, tables ? acc.external_account_id : acc.id, windowFrom, dailyFrom, acc.id, SYSTEM_RECONCILIATION_PAYEE],
  );
  return rows[0]?.from ?? dailyFrom;
}

/** Which pull each account gets this sync. */
export function choosePullMode(input: { reimport: boolean; hasBackfill: boolean; hasImports: boolean }): PullMode {
  if (input.reimport) return 'full';
  if (input.hasBackfill) return 'resume';
  return input.hasImports ? 'daily' : 'full';
}

/**
 * Resume points, and which accounts had an import (budget-yv0c): the budget has rows of the bank account they are linked to,
 * wherever those are now, or they hold rows that no other account's bank account sent. Those may be from a bank account they
 * were linked to before: then only the last days are read, because older rows would change a balance the person has checked.
 */
async function loadPullState(
  pg: Queryable,
  provider: string,
  linked: readonly LinkedAccountRow[],
): Promise<{ backfill: Map<string, BackfillPoint>; imported: Set<string> }> {
  const accountIds = linked.map((acc) => acc.id);
  const backfill = new Map<string, BackfillPoint>();
  const imported = new Set<string>();
  if (accountIds.length === 0) return { backfill, imported };
  const points = await pg.query<{ account_id: string } & BackfillPoint>(
    `SELECT account_id, cursor, before_date::text AS before_date, rows_pulled
     FROM public.connection_account_backfill WHERE account_id = ANY($1::text[])`,
    [accountIds],
  );
  for (const { account_id, ...point } of points.rows) backfill.set(account_id, point);
  const tables = providerTables(provider);
  const withRows = await pg.query<{ id: string }>(
    `SELECT a.id FROM public.accounts a
     WHERE a.id = ANY($1::text[])
       AND (${tables ? `EXISTS (SELECT 1 FROM public.${tables.transactions} p WHERE p.budget_id = a.budget_id AND p.${tables.account} = a.external_account_id) OR` : ''}
            EXISTS (SELECT 1 FROM public.transactions t
                    JOIN public.connection_transactions s ON s.transaction_id = t.id
                    ${tables ? `LEFT JOIN public.${tables.transactions} p ON p.transaction_id = t.id` : ''}
                    WHERE t.account_id = a.id
                      ${tables ? `AND NOT EXISTS (SELECT 1 FROM public.accounts o WHERE o.budget_id = a.budget_id AND o.id <> a.id AND NOT o.deleted AND o.external_account_id = p.${tables.account})` : ''}))`,
    [accountIds],
  );
  for (const { id } of withRows.rows) imported.add(id);
  return { backfill, imported };
}

async function saveBackfill(pg: Queryable, accountId: string, point: BackfillPoint | null): Promise<void> {
  if (point == null) {
    await pg.query('DELETE FROM public.connection_account_backfill WHERE account_id = $1', [accountId]);
    return;
  }
  await pg.query(
    `INSERT INTO public.connection_account_backfill (account_id, cursor, before_date, rows_pulled)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (account_id) DO UPDATE
       SET cursor = EXCLUDED.cursor, before_date = EXCLUDED.before_date,
           rows_pulled = EXCLUDED.rows_pulled, updated_at = now()`,
    [accountId, point.cursor, point.before_date, point.rows_pulled],
  );
}

/** Where a history pull that stopped early continues; null when it reached the end. */
function nextBackfill(pull: TransactionPull, to: string, previousRows: number): BackfillPoint | null {
  if (!pull.hasMore) return null;
  return {
    cursor: pull.cursor ?? null,
    before_date: pull.oldestDate ?? to,
    rows_pulled: previousRows + pull.transactions.length,
  };
}

/**
 * Sync all linked budget accounts of one connection.
 *
 * Phase 1 (no transaction, no lock): snapshot the watermark and linked
 * accounts, then pull every account from upstream — each pull bounded by a
 * timeout, so a slow bank can only delay this sync, never pin a pooled
 * client or a row lock.
 * Phase 2 (one short server-side transaction): lock the connection row
 * (`FOR NO KEY UPDATE` serializes concurrent syncs of the same connection exactly as
 * before), verify the watermark is unchanged since the snapshot — if another
 * sync committed meanwhile our fetched data may be stale, so we roll back and
 * start over from a fresh snapshot — then write inserts, refreshes, sweeps
 * and balance moves together.
 */
export async function syncConnectionTransactions(input: {
  userId: string;
  connectionId: string;
  aggregator: BankAggregator;
  /** Re-import history: every account gets a full pull (see PullMode), resume points restart. */
  ignoreWatermark?: boolean;
  /** Per-account upstream pull timeout (test seam; defaults to UPSTREAM_TIMEOUT_MS, FULL_IMPORT_TIMEOUT_MS for history pulls). */
  upstreamTimeoutMs?: number;
  /** How long to wait for another writer of the budget (test seam; defaults to 5 minutes). */
  writeLockTimeout?: '200ms' | '5min';
  /** Per-account row cap of a history pull (test seam; defaults to FULL_IMPORT_MAX_ROWS). */
  fullImportMaxRows?: number;
  /** Called between accounts and per upstream row in phase 2 (job heartbeat; keep it cheap). */
  onProgress?: () => void;
  /**
   * Cancellation point: runs before phase 2 opens its transaction and again
   * right before COMMIT. Throwing aborts (and rolls back) the whole sync, so a
   * cancelled run is all-or-nothing.
   */
  beforeCommit?: () => void | Promise<void>;
}): Promise<SyncResult> {
  const { userId, connectionId } = input;

  const row = await getConnectionByUser(userId, connectionId);
  if (!row) throw new HttpError(404, 'connection not found');

  return serialized(row.id, async () => {
    for (let attempt = 1; attempt <= MAX_RACE_ATTEMPTS; attempt++) {
      const result = await syncOnce(input, row);
      if (result) return result;
    }
    throw new HttpError(409, 'connection sync raced with another sync; retry');
  });
}

/** One fetch-then-write pass; null when the watermark moved under us (caller retries). */
async function syncOnce(
  input: Parameters<typeof syncConnectionTransactions>[0],
  row: ConnectionRow,
): Promise<SyncResult | null> {
  const { ledger } = await import('../budget');
  const { aggregator } = input;

  // ---- Phase 1: snapshot + upstream pulls, no transaction open ----------
  const snapshot = await pool.query<{ last_synced_at: Date | null }>(
    'SELECT last_synced_at FROM public.connections WHERE id = $1',
    [row.id],
  );
  // Kept only for the race check in phase 2; pull windows come from the mode.
  const snapshotAt = snapshot.rows[0]?.last_synced_at ?? null;
  const windowDays = effectiveSyncWindowDays(row.sync_window_days, await getSyncWindowDays());
  const windowFrom = pullFrom(null, windowDays);
  const dailyFrom = dailyPullFrom(windowDays);
  const to = today();
  const maxRows = input.fullImportMaxRows ?? FULL_IMPORT_MAX_ROWS;

  // Budget accounts linked to upstream accounts of this connection:
  // unlinked accounts are skipped — mirroring is a budget-module concern.
  // So are closed ones, until they are reopened: see `gapFrom`.
  const linkedSql = `SELECT ac.id, ac.budget_id, ac.external_account_id, ac.currency
         FROM public.accounts ac
         JOIN public.connections c ON c.id = ac.connection_id
         WHERE ac.connection_id = $1 AND ac.external_account_id IS NOT NULL
           AND ac.deleted = false AND NOT ac.closed`;
  const linked = (await pool.query<LinkedAccountRow>(linkedSql, [row.id])).rows;

  const timeoutMs = input.upstreamTimeoutMs ?? UPSTREAM_TIMEOUT_MS;
  const historyTimeoutMs = input.upstreamTimeoutMs ?? FULL_IMPORT_TIMEOUT_MS;
  const identities = linked.length > 0 ? await upstreamIdentities(aggregator, row.external_id, timeoutMs) : new Map<string, AccountIdentity>();
  const pullState = await loadPullState(pool, row.provider, linked);
  const fetched = new Map<string, FetchedAccount>();
  // Phase timings, logged once per pass so a slow sync is diagnosable from logs.
  const startedAt = Date.now();
  const timings: Record<string, unknown> = { pull_ms: {} as Record<string, number> };
  for (const acc of linked) {
    const pullStart = Date.now();
    const point = pullState.backfill.get(acc.id);
    const mode = choosePullMode({
      reimport: input.ignoreWatermark === true,
      hasBackfill: point !== undefined,
      hasImports: pullState.imported.has(acc.id),
    });
    let pages = 0;
    const pull = (window: { from: string | null; to?: string; cursor?: string | null }, ms: number) =>
      withTimeout(
        aggregator.listTransactions(acc.external_account_id, {
          ...(window.from != null ? { from: window.from } : {}),
          ...(window.to !== undefined ? { to: window.to } : {}),
          maxResults: maxRows,
          ...(window.cursor != null ? { cursor: window.cursor } : {}),
          onPage: () => {
            pages += 1;
            input.onProgress?.();
          },
        }),
        ms,
        `upstream listTransactions(${acc.external_account_id})`,
      );

    /** The rows from `from` to today, and the ids of all rows seen, also outside that period; `complete`: every one of those days was read. */
    const pullPeriod = async (from: string | null, ms: number) => {
      const wider = from === null ? null : new Date(Date.parse(from) - STILL_THERE_DAYS * 86_400_000).toISOString().slice(0, 10);
      let sawAll = true;
      const all = await pull({ from: wider }, ms).catch((err: unknown) => {
        // The days around the period are only a look: without them the period still comes in, and nothing counts as withdrawn.
        // Not when the bank gave no page at all, or refused us (login, too many requests): it would do the same again.
        if (from === null || pages === 0 || (err instanceof AggregatorError && err.kind !== 'transient')) throw err;
        console.warn(`Connections sync: account ${acc.external_account_id}: the days around the period could not be read (${err instanceof Error ? err.message : String(err)}); reading the period alone`);
        sawAll = false;
        return pull({ from, to }, ms);
      });
      const inPeriod = ({ date }: AggregatedTransaction) => (from === null || date.slice(0, 10) >= from) && date.slice(0, 10) <= to;
      return { ...all, transactions: all.transactions.filter(inPeriod), stillThere: new Set(all.transactions.map((t) => t.externalId)), shown: all.transactions, shownFrom: wider, complete: sawAll && !all.hasMore };
    };

    let entry: FetchedAccount;
    let history: TransactionPull | undefined;
    let recentFrom = dailyFrom;
    if (mode === 'full') {
      // The whole window, newest first. Complete = the sweep may cover it all
      // (All history is an arbitrarily old floor in SQL rather than NULL).
      const full = await pullPeriod(windowFrom, historyTimeoutMs);
      history = full;
      entry = {
        acc,
        transactions: full.transactions,
        stillThere: full.stillThere,
        shown: full.shown,
        shownFrom: full.shownFrom,
        complete: full.complete,
        sweepFrom: windowFrom ?? '0001-01-01',
        empty: history.transactions.length === 0,
        backfill: nextBackfill(history, to, 0),
      };
    } else {
      // Only the usual days are swept: a bank may keep fewer than a long gap has.
      recentFrom = await gapFrom(pool, row.provider, acc, dailyFrom, windowFrom);
      const daily = await pullPeriod(recentFrom, recentFrom < dailyFrom ? historyTimeoutMs : timeoutMs);
      entry = { acc, transactions: daily.transactions, stillThere: daily.stillThere, shown: daily.shown, shownFrom: daily.shownFrom, complete: daily.complete, sweepFrom: dailyFrom, empty: daily.transactions.length === 0, backfill: undefined };
      if (mode === 'resume' && point) {
        // Older pages from the stored point. Never swept: this pull covers
        // only part of the window.
        history = await pull({ from: windowFrom, to: point.before_date, cursor: point.cursor }, historyTimeoutMs);
        const have = new Set(entry.transactions.map((t) => t.externalId));
        entry.transactions = [...entry.transactions, ...history.transactions.filter((t) => !have.has(t.externalId))];
        entry.backfill = nextBackfill(history, point.before_date, point.rows_pulled);
      }
      if (mode === 'daily') history = daily;
    }
    fetched.set(acc.id, entry);
    console.info(
      `Connections sync ${row.id}: pull ${JSON.stringify({
        account: acc.external_account_id,
        mode,
        from: mode === 'full' ? windowFrom : mode === 'daily' ? recentFrom : point?.before_date,
        pages: history?.pages ?? null,
        rows: history?.transactions.length ?? 0,
        oldest: history?.oldestDate ?? null,
        hit_cap: history?.hasMore ?? false,
        ...(mode === 'resume' ? { daily_rows: entry.transactions.length - (history?.transactions.length ?? 0) } : {}),
      })}`,
    );
    (timings.pull_ms as Record<string, number>)[acc.external_account_id] = Date.now() - pullStart;
    input.onProgress?.();
  }
  const currencies = await upstreamCurrencies(aggregator, row.external_id, linked, timeoutMs);
  await input.beforeCommit?.();

  // ---- Phase 2: short write transaction ---------------------------------
  let rowsStart = Date.now();
  let rowCount = 0;
  const pg = await pool.connect();
  try {
    await pg.query('BEGIN');

    const result = emptySyncResult();
    const insertedByBudget = new Map<string, string[]>();

    // Every other writer of a budget's imported rows (another sync, applying a renaming rule and taking it back, the backfill)
    // holds this per-budget lock too, so no two ever lock rows or payees in different orders. Syncs of one budget write one
    // after another. Taken before any row lock: a sync that waits here blocks nobody. Budgets are locked in id order. The limit is
    // longer than the server lets a dead holder keep its transaction open (core/db); past it the job fails and is retried.
    await ledger.lockBudgetImportWritesWithin(pg, [...new Set([...fetched.values()].map(({ acc }) => acc.budget_id))], input.writeLockTimeout ?? '5min');

    // Lock the connection row so concurrent syncs cannot double-write, then
    // re-check: if another sync committed since our snapshot, our upstream
    // data is stale (its sweep could tombstone rows the other sync added).
    // Not FOR UPDATE: an account changed twice in one transaction (a first transfer) has its connection checked under a key-share
    // lock, so a person holding the account would wait for the whole sync, and the sync then for the account.
    const locked = await pg.query<{ last_synced_at: Date | null }>(
      'SELECT last_synced_at FROM public.connections WHERE id = $1 FOR NO KEY UPDATE',
      [row.id],
    );
    if ((locked.rows[0]?.last_synced_at?.getTime() ?? null) !== (snapshotAt?.getTime() ?? null)) {
      await pg.query('ROLLBACK');
      return null;
    }

    // Only accounts we actually pulled (links may have changed meanwhile).
    const stillLinked = (await pg.query<LinkedAccountRow>(linkedSql, [row.id])).rows;
    rowsStart = Date.now();

    const written: LinkedAccountRow[] = [];
    /** By account: a withdrawn row leaves the account it is in now, which another budget account's pull may decide. */
    const allDeltas = new Map<string, AccountDeltas>();
    const budgetOf = new Map<string, string>();
    for (const { id, external_account_id: linkedTo } of stillLinked) {
      const pulled = fetched.get(id);
      if (!pulled) continue;
      const { acc } = pulled;
      const upstream = { transactions: pulled.transactions };
      const seen = new Set(upstream.transactions.map((txn) => txn.externalId));

      input.onProgress?.();
      const bank = { provider: row.provider, budgetId: acc.budget_id, externalId: acc.external_account_id };
      // Who holds the account says which side of a payment is the other party's, which field rules ask about.
      const pullHolder = await holderOfPull(pg, bank, identities.get(acc.external_account_id), upstream.transactions);
      const factsOf = (txn: AggregatedTransaction) => providerBankFields(row.provider, txn.raw, txn.amount, pullHolder);
      // Budget's ledger API: rename rules + create-or-find, cached per batch.
      let resolver = ledger.createImportPayeeResolver(pg, acc.budget_id);
      const deltas = deltasOf(allDeltas, acc.id);
      budgetOf.set(acc.id, acc.budget_id);

      // Before anything asks which bank ids are known.
      const { taken, doubtful } = await takeOverNewIds(pg, ledger, { id: acc.id, ...bank, identity: identities.get(acc.external_account_id) }, upstream.transactions);
      result.possible_doubles += doubtful;
      if (taken + doubtful > 0)
        console.info(`Connections sync: account ${acc.external_account_id} was connected again: ${taken} rows took over their new bank id, ${doubtful} may be there twice`);

      /** The rows a complete answer lacks; those outside the period only while they wait for their second answer. */
      const missingRows = async () =>
        (pulled.complete ? await listSweepRows(pg, row.provider, acc, pulled.sweepFrom, to) : []).filter((r) => !pulled.stillThere.has(r.external_transaction_id));
      /** No pull that lacks a row compares it with what the bank sent, so an edit is noticed only here. */
      const untouched = (old: SweepRow) => old.shadow_synced !== null && samePayload(payloadFromRow(old), old.shadow_synced);

      // Only a complete answer says that the bank no longer has a pending row.
      if (pulled.complete) {
        const removable = new Map((await missingRows()).filter((old) => old.pending && untouched(old)).map((old) => [old.id, old]));
        const answer = { rows: pulled.shown, from: pulled.shownFrom, to, imported: seen };
        const { taken, cleared: nowCleared, unpaired } = await takeOverBooked(pg, ledger, bank, answer, new Set(removable.keys()));
        for (const { account_id, amount } of nowCleared) {
          budgetOf.set(account_id, acc.budget_id);
          const moved = deltasOf(allDeltas, account_id);
          moved.uncleared_delta -= Number(amount);
          moved.cleared_delta += Number(amount);
        }
        // From the days outside the period only what stands for a pending row comes in: the rows that took over an id, and those a
        // pending row goes for in the cleanup below.
        const outside = unpaired.filter(({ txn }) => !seen.has(txn.externalId));
        for (const id of taken.values()) removable.delete(id);
        const comeIn = [
          ...pulled.shown.filter((txn) => taken.has(txn.externalId) && !seen.has(txn.externalId)),
          ...comesInFor([...removable.values()], unpaired.filter(({ txn }) => seen.has(txn.externalId)), outside),
        ];
        for (const txn of comeIn) {
          upstream.transactions.push(txn);
          seen.add(txn.externalId);
        }
      }

      // In one statement and not in the loop below, which leaves out a row that was moved to another account.
      await pg.query(
        `UPDATE public.connection_transactions SET missing_since = NULL
          WHERE budget_id = $1 AND provider = $2 AND external_transaction_id = ANY($3::text[]) AND missing_since IS NOT NULL`,
        [acc.budget_id, row.provider, [...pulled.stillThere]],
      );
      // What the sync deleted and the bank shows again is back before the rows are read, so it follows the bank like any other. Also
      // from the days around the period: a row the bank left out for a while may be older than the period by now. There only a
      // booked one: a pending one may have gone for its booked one, and no cleanup reaches those days to remove it again.
      const { rows: shownAgain } = await pg.query<{ id: string }>(
        `SELECT s.transaction_id AS id FROM public.connection_transactions s
          WHERE s.budget_id = $1 AND s.provider = $2 AND s.external_transaction_id = ANY($3::text[]) AND s.removed_by_sync ORDER BY 1`,
        [acc.budget_id, row.provider, [...seen, ...pulled.shown.filter((txn) => txn.cleared).map((txn) => txn.externalId)]],
      );
      for (const { id } of shownAgain) {
        const back = await ledger.restoreTransaction(pg, id, acc.id);
        if (!back) continue;
        await pg.query('UPDATE public.connection_transactions SET removed_by_sync = false WHERE transaction_id = $1', [id]);
        result.restored += 1;
        budgetOf.set(back.account_id, acc.budget_id);
        deltasOf(allDeltas, back.account_id)[back.cleared === 'uncleared' ? 'uncleared_delta' : 'cleared_delta'] += Number(back.amount);
      }
      /** The new rows the bank has booked, for the pending ones they may replace. */
      const booked: { date: string; amount: number }[] = [];

      // The typed copy of each row's object, written together after the rows.
      const typed = new Map<string, TypedRow>();
      const bankIds = new Map<string, string>();
      /**
       * The bank's own data of a row whose bank id is known (its typed columns) follows every pull that has the row, wherever the
       * person moved it and whatever they changed: a moved pending one must be known as booked, or it would count as pending for good
       * and could stand for another payment (budget-qsou, budget-7klb). Nothing of the transaction itself changes by this. Not a
       * deleted row. From the days around the period only for a row stored as pending. A bank id sent twice in one pull: the last object wins, the amount before the pull stays.
       */
      const bankDataOf = (transactionId: string, synced: number | null, txn: AggregatedTransaction): TypedRow => ({
        transactionId,
        amount: txn.amount,
        previousAmount: typed.has(transactionId) ? typed.get(transactionId)!.previousAmount : synced,
        raw: txn.raw,
      });
      const shownOutside = new Map(pulled.shown.filter((txn) => !seen.has(txn.externalId)).map((txn) => [txn.externalId, txn]));
      const pendingOutside = await listPendingByBankId(pg, bank, [...shownOutside.keys()]);
      for (const known of pendingOutside) {
        typed.set(known.id, bankDataOf(known.id, known.synced_amount, shownOutside.get(known.external_id)!));
        bankIds.set(known.id, known.external_id);
      }
      const isPaidInstallmentCopy = paidInstallmentCheck({ id: acc.id, budgetId: acc.budget_id, provider: row.provider }, [
        ...upstream.transactions,
        ...pendingOutside.map((known) => shownOutside.get(known.external_id)!),
      ]);

      for (const txn of upstream.transactions) {
        input.onProgress?.();
        rowCount += 1;
        // One SAVEPOINT per row: an unexpected failure rolls back that row
        // alone (counted in `failed`), the rest of the batch still commits.
        // Every upstream id is in `seen`, so the sweep never touches a
        // skipped or failed row's target.
        const before = { result: structuredClone(result), deltas: { ...deltas } };
        let typedRow: TypedRow | undefined;
        await pg.query('SAVEPOINT sync_row');
        // False only while a failed row's rollback itself fails (the outer catch then aborts the run).
        let savepointUsable = true;
        try {
          const milli = txn.amount;
          const importId = `${row.provider}:${txn.externalId}`;
          const readExisting = async () => (
            await pg.query<ExistingTxnRow>(
              `SELECT t.id, t.date::text AS date, t.amount, t.memo, t.cleared,
                      p.name AS payee_name, t.payee_id,
                      s.blocked AS shadow_blocked,
                      CASE WHEN s.transaction_id IS NOT NULL THEN jsonb_build_object('date', s.synced_date, 'amount', s.synced_amount,
                        'memo', s.synced_memo, 'payee', s.synced_payee_name) END AS shadow_synced,
                      COALESCE(s.bank_text, CASE WHEN s.raw_received_at IS NOT NULL THEN '' END) AS shadow_bank_text, t.import_payee_name
               FROM public.transactions t
               LEFT JOIN public.connection_transactions s ON s.transaction_id = t.id
               LEFT JOIN public.payees p ON p.id = t.payee_id
               WHERE t.account_id = $1 AND t.import_id = $2 AND NOT t.deleted`,
              [acc.id, importId],
            )
          ).rows[0];
          let existing = await readExisting();
          // A row this sync may change is locked, then read again: a person who edited, moved or deleted it since would otherwise
          // have the change counted twice in the balance. The other rows stay free for people while a long sync runs.
          if (existing && existing.shadow_synced != null && !existing.shadow_blocked && !sameAsStored(existing, txn).all) {
            await pg.query('SELECT 1 FROM public.transactions WHERE id = $1 FOR NO KEY UPDATE', [existing.id]);
            existing = await readExisting();
          }

          if (!existing) {
            // The shadow key (budget, provider, bank id) is per budget: a bank
            // id already imported in this budget (deleted, or into another of
            // its accounts) is skipped, never inserted twice. Another budget's
            // copy is not a conflict.
            const prior = await findImportedBankId(pg, acc.budget_id, row.provider, txn.externalId);
            if (prior) {
              recordSkip(result, prior, acc);
              if (!prior.deleted) typedRow = bankDataOf(prior.transaction_id, prior.synced_amount, txn);
              continue;
            }
            if (await isPaidInstallmentCopy(pg, txn)) {
              result.skipped_paid_installment += 1;
              console.info(`Connections sync: bank transaction ${txn.externalId} skipped: ${PAID_INSTALLMENT_REASON}`);
              continue;
            }
            // Fresh import — bank-confirmed rows land cleared (the user-visible
            // "synced" semantic); unapproved, uncategorized (the review flow
            // owns categorization). The shadow stores the date-only form the
            // read-back path (`t.date::text`) compares against — a raw upstream
            // timestamp would mismatch itself on the very next pull.
            const cleared = txn.cleared ? 'cleared' : 'uncleared';
            const payee = await resolver.resolve(txn.description, factsOf(txn));
            const insertedId = await ledger.insertImportedTransaction(pg, {
              budgetId: acc.budget_id,
              accountId: acc.id,
              date: txn.date.slice(0, 10),
              amount: milli,
              payeeId: payee.id,
              importId,
              importPayeeName: payee.importName || null,
              cleared,
            });
            // The text said "Transfer : <account>": the row stays an ordinary uncategorized
            // one (no payee-only half transfer, no mirror: the other side may arrive from the
            // other bank) and the matcher is told which account it is probably with.
            if (payee.transferAccountId && payee.transferAccountId !== acc.id) {
              await ledger.setTransferHint(pg, acc.budget_id, insertedId, payee.transferAccountId);
            }
            await pg.query(
              `INSERT INTO connection_transactions
                 (transaction_id, budget_id, provider, external_transaction_id, blocked, raw_received_at, bank_text, synced_date, synced_amount, synced_memo, synced_payee_name)
               VALUES ($1, $2, $3, $4, false, now(), $5, $6, $7, '', $8)`,
              [
                insertedId,
                acc.budget_id,
                row.provider,
                txn.externalId,
                txn.description.trim() || null,
                txn.date.slice(0, 10),
                milli,
                payee.name,
              ],
            );
            typedRow = { transactionId: insertedId, amount: milli, raw: txn.raw };
            result.added += 1;
            if (txn.cleared) booked.push({ date: txn.date.slice(0, 10), amount: milli });
            const fresh = insertedByBudget.get(acc.budget_id) ?? [];
            fresh.push(insertedId);
            insertedByBudget.set(acc.budget_id, fresh);
            deltas[cleared === 'cleared' ? 'cleared_delta' : 'uncleared_delta'] += milli;
            continue;
          }

          // Metadata only: refresh the provider's raw object on every pull of a
          // shadowed row, whatever the engine decides below (blocked, duplicate,
          // updated). Inside the row's savepoint, so a failed row rolls it back
          // too. Never touches user-visible fields or updated_at. Skipped bank
          // ids (deleted, or imported into another account) get no raw write.
          if (existing.shadow_synced != null) {
            // The bank text of the latest pull is recorded in the same statement as the object it came from, on every path
            // that sees the row (the refresh and duplicate paths below only READ the previous values, selected above), so
            // `bank_text` always equals the text of the last pull and a text change that keeps the payee is not forgotten.
            await pg.query(
              'UPDATE connection_transactions SET raw_received_at = now(), bank_text = $2 WHERE transaction_id = $1',
              [existing.id, txn.description.trim() || null],
            );
            typedRow = bankDataOf(existing.id, existing.shadow_synced.amount, txn);
          }

          if (existing.shadow_blocked || existing.shadow_synced == null) {
            // User-modified engine rows stay frozen; rows without a shadow
            // record (e.g. statement import sharing the import id) were never
            // engine-owned — never touch either kind.
            result.blocked += 1;
            continue;
          }

          const current = payloadFromRow(existing);
          if (!samePayload(current, existing.shadow_synced)) {
            await pg.query(
              'UPDATE connection_transactions SET blocked = true, updated_at = now() WHERE transaction_id = $1',
              [existing.id],
            );
            result.blocked += 1;
            continue;
          }

          // A renaming rule added, changed or removed later never moves a stored row by itself (docs/decisions.md, "Rules
          // apply going forward"): a row whose bank TEXT is the one it was stored under stays as it is, whatever the rules say
          // now, and a row whose text the bank really changed takes the current rules. What the stored text was comes from
          // (1) the text the last pull recorded (`bank_text`; the other columns are NOT compared: balance, status, updatedAt change
          // on most pulls), or (2) the import name, when it is the bank text. A row with no stored text at all counts as
          // UNCHANGED (never re-resolved merely for that).
          const { textKept, all: unchanged } = sameAsStored(existing, txn);
          if (unchanged) {
            result.duplicates += 1;
            continue;
          }

          // What the text means, read only: a row that stays as it is must not create payees.
          const upstreamPayee = await resolver.peek(txn.description, factsOf(txn));
          // The ledger's read-back form is date-only (`t.date::text`); compare
          // like with like so unchanged upstream rows stay duplicates.
          const upstreamPayload = (payee: string): OwnedPayload => ({
            date: txn.date.slice(0, 10),
            amount: milli,
            memo: '',
            payee,
          });
          if (samePayload(current, upstreamPayload(upstreamPayee.name))) {
            result.duplicates += 1;
            continue;
          }

          // Upstream changed a row the user left untouched → refresh the owned
          // fields; cleared/approved state is preserved.
          // The bank moved the date or amount of a row whose text it did not change (the stored import name is the text):
          // the row follows the bank, its payee, import name and hint stay as they were stored.
          const keepStored = textKept;
          // The row is being changed: ONE resolve() decides payee, shadow name, import name
          // and hint, so the row and its shadow always agree (a peek made before the
          // resolve could adopt a name-only payee would disagree with the stored row,
          // and the next sync would freeze it).
          const resolved = keepStored ? null : await resolver.resolve(txn.description, factsOf(txn));
          const payeeId = resolved ? resolved.id : existing.payee_id;
          const storedName = resolved ? resolved.name : current.payee;
          await ledger.refreshImportedTransaction(pg, existing.id, {
            date: txn.date.slice(0, 10),
            amount: milli,
            payeeId,
            importPayeeName: (resolved ? resolved.importName : keepStored ? existing.import_payee_name : current.payee) || null,
          });
          // The hint follows the row: a refreshed row of transfer text keeps or gets it, any other text drops it.
          if (resolved) {
            if (resolved.transferAccountId && resolved.transferAccountId !== acc.id) {
              await ledger.setTransferHint(pg, acc.budget_id, existing.id, resolved.transferAccountId);
            } else {
              await ledger.clearTransferHints(pg, acc.budget_id, [existing.id]);
            }
          }
          await pg.query(
            `UPDATE connection_transactions
             SET synced_date = $2, synced_amount = $3, synced_memo = '', synced_payee_name = $4, updated_at = now()
             WHERE transaction_id = $1`,
            [existing.id, txn.date.slice(0, 10), milli, storedName],
          );
          result.updated += 1;
          const bucket = existing.cleared === 'uncleared' ? 'uncleared_delta' : 'cleared_delta';
          deltas[bucket] += milli - Number(existing.amount);
        } catch (err) {
          savepointUsable = false;
          await pg.query('ROLLBACK TO SAVEPOINT sync_row');
          savepointUsable = true;
          typedRow = undefined;
          Object.assign(result, before.result);
          Object.assign(deltas, before.deltas);
          // The rollback may have undone a payee the resolver cached.
          resolver = ledger.createImportPayeeResolver(pg, acc.budget_id);
          recordFailure(result, txn.externalId, err);
        } finally {
          if (savepointUsable) await pg.query('RELEASE SAVEPOINT sync_row');
          if (typedRow) {
            typed.set(typedRow.transactionId, typedRow);
            bankIds.set(typedRow.transactionId, txn.externalId);
          }
        }
      }

      // Missing-upstream deletes: engine-owned, unblocked rows within the
      // pulled window that no longer exist upstream are tombstoned, once two
      // answers MISSING_DAYS apart lack them (an answer can be too short,
      // budget-2qhi), or at once when a new booked row replaces a pending one.
      // Blocked rows are kept whatever upstream does.
      //
      // "Missing from the response" only means "deleted upstream" when the
      // response provably covered the whole window [sweepFrom, to]. The
      // adapter reports `hasMore` for any truncated pull (page/result cap);
      // then we skip the sweep for this account this run. So it does when the
      // bank sent no row at all for a window it has rows in: that looks like
      // a failure at the bank (budget-yznv). Rows outside [sweepFrom, to] (older, or future-dated)
      // are never swept, and reconciled rows are never tombstoned.
      if (!pulled.complete) {
        console.warn(
          `Connections sync: upstream pull for account ${acc.external_account_id} was incomplete (hasMore); skipping tombstone sweep this run`,
        );
      }
      const tracked = await missingRows();
      // The pending ones that new booked rows replace. A guess by amount and day, so a row comes back when the bank sends it again.
      const replaced = pairOff(tracked.filter((old) => old.pending && untouched(old)), booked);
      // For a row that waits from before the period, the days before it count: the pull asked for them too.
      // One whose replacement just came in goes in any case: it would count twice.
      const nothingSent = (old: SweepRow) => !replaced.has(old.id) && (old.date < pulled.sweepFrom ? pulled.stillThere.size === 0 : pulled.empty);
      const keptEmpty = tracked.filter(nothingSent).length;
      if (keptEmpty > 0) {
        result.kept_empty_answer += keptEmpty;
        console.warn(`Connections sync: the bank sent no rows for account ${acc.external_account_id}, which has ${keptEmpty} since ${pulled.sweepFrom}; none is deleted`);
      }
      const missing = tracked.filter((old) => !nothingSent(old) && untouched(old));
      const waiting = missing.filter((old) => !old.overdue && !replaced.has(old.id));
      for (const trackedRow of missing) {
        input.onProgress?.();
        if (!trackedRow.overdue && !replaced.has(trackedRow.id)) continue;
        const removed = await ledger.tombstoneTransaction(pg, trackedRow.id, trackedRow.account_id);
        if (!removed) continue;
        await pg.query('UPDATE public.connection_transactions SET removed_by_sync = true WHERE transaction_id = $1', [trackedRow.id]);
        budgetOf.set(trackedRow.account_id, acc.budget_id);
        deltasOf(allDeltas, trackedRow.account_id)[removed.cleared === 'uncleared' ? 'uncleared_delta' : 'cleared_delta'] -= Number(removed.amount);
        result.deleted += 1;
      }
      // The first time stays: several syncs run in a day.
      await pg.query('UPDATE public.connection_transactions SET missing_since = now() WHERE transaction_id = ANY($1::text[]) AND missing_since IS NULL', [
        waiting.map((old) => old.id),
      ]);
      result.kept_missing += waiting.length;

      // Who holds the account decides which side of a row is ours, so it is stored before the typed rows; again after them,
      // because the rows complete what the account object lacks. Not when the account was linked elsewhere during the pull.
      // Lock order: the identity row before the account's own (currency, balances: at the end), as in every other writer; and
      // only now, so a person saving the bank details does not wait for the whole pull to be written.
      const storeIdentity = () =>
        bestEffort(pg, `identity of account ${acc.id}`, async () => {
          if (linkedTo !== acc.external_account_id) return;
          await saveAccountIdentity(pg, ledger.saveBankAccountIdentity, acc.id, bank, identities.get(acc.external_account_id));
        });
      const hooks = {
        ...(input.onProgress ? { onProgress: input.onProgress } : {}),
        onFailed: (id: string, err: unknown) =>
          console.warn(`Connections sync: typed columns of transaction ${id} not stored: ${err instanceof Error ? err.message : String(err)}`),
      };
      await storeIdentity();
      let holder: AccountIdentity | null = null;
      await bestEffort(pg, `holder of account ${acc.id}`, async () => {
        holder = await holderOf(pg, bank);
      });
      // Not best effort as a whole: the matcher reads these. A row that cannot even keep its hints counts as failed, never silently.
      await saveProviderRowsEach(pg, ledger, { provider: row.provider, budgetId: acc.budget_id, holder }, [...typed.values()], {
        ...hooks,
        onFailed: (id, err, partly) => (partly ? hooks.onFailed(id, err) : recordFailure(result, bankIds.get(id) ?? id, err)),
      });
      await storeIdentity();
      await bestEffort(pg, `other parties of account ${acc.id}`, () => settleSides(pg, ledger, bank, hooks));

      // Linked elsewhere during the pull: how far this one got is about the old bank account, so an unfinished import starts over.
      if (linkedTo === acc.external_account_id) {
        if (pulled.backfill !== undefined) await saveBackfill(pg, acc.id, pulled.backfill);
      } else if (pulled.backfill) await saveBackfill(pg, acc.id, { cursor: null, before_date: to, rows_pulled: 0 });

      written.push(acc);
    }

    timings.rows = rowCount;
    timings.rows_ms = Date.now() - rowsStart;

    // Pair transfers between the budget's own accounts (card payments, PIX/TED
    // between own accounts, payee rules); idempotent, so it also backfills
    // rows imported earlier.
    const linkStart = Date.now();
    for (const budgetId of new Set(stillLinked.filter((a) => fetched.has(a.id)).map((a) => a.budget_id))) {
      input.onProgress?.();
      await ledger.linkTransfers(pg, budgetId);
    }
    timings.link_transfers_ms = Date.now() - linkStart;

    // Fresh rows take their payee's standing category answer where the
    // Categorize queue would count them as waiting, after transfers are linked
    // so a linked transfer keeps no category.
    for (const [budgetId, ids] of insertedByBudget) {
      await ledger.applyPayeeCategoryAnswer(pg, budgetId, ids);
    }

    // The account rows last, in id order, after every payee and transaction (see applyBalanceDeltas): a person adding a
    // transaction holds its payee and then asks for the account, so an account held while more rows are written is a deadlock.
    const externalOf = new Map(written.map((acc) => [acc.id, acc.external_account_id]));
    for (const [accountId, deltas] of [...allDeltas].sort(([a], [z]) => (a < z ? -1 : 1))) {
      // G1: adopt the provider's currency while the account has none (a
      // user-set value is never overwritten; the UPDATE re-checks IS NULL).
      const code = currencies.get(externalOf.get(accountId) ?? '');
      if (code) await ledger.adoptAccountCurrency(pg, accountId, code);
      if (deltas.cleared_delta !== 0 || deltas.uncleared_delta !== 0) {
        await ledger.applyBalanceDeltas(pg, budgetOf.get(accountId)!, [{ account_id: accountId, ...deltas }]);
      }
    }

    await pg.query(
      'UPDATE public.connections SET last_synced_at = now(), updated_at = now() WHERE id = $1',
      [row.id],
    );

    await input.beforeCommit?.();
    const commitStart = Date.now();
    await pg.query('COMMIT');
    timings.commit_ms = Date.now() - commitStart;
    timings.total_ms = Date.now() - startedAt;
    console.info(`Connections sync ${row.id}: timings ${JSON.stringify(timings)}`);
    if (result.skipped_deleted + result.skipped_other_account + result.failed > 0) {
      console.warn(
        `Connections sync ${row.id}: skipped ${result.skipped_deleted} deleted and ${result.skipped_other_account} imported into another account; ${result.failed} failed`,
      );
    }
    return result;
  } catch (err) {
    timings.rows = rowCount;
    timings.rows_ms ??= Date.now() - rowsStart;
    timings.total_ms = Date.now() - startedAt;
    console.warn(`Connections sync ${row.id}: rolled back; timings so far ${JSON.stringify(timings)}`);
    await pg.query('ROLLBACK');
    throw err;
  } finally {
    pg.release();
  }
}

/**
 * Full connection refresh, run by the `connections_sync` job (manual sync,
 * webhooks and the 6h sweep all enqueue it): pull new transactions through the
 * engine and stamp the watermark. Item/connection status is owned by the job
 * (see activities.ts) and webhook events, not by this function.
 */
export async function refreshConnection(input: {
  userId: string;
  connectionId: string;
  aggregator: BankAggregator;
  /** Re-import history: a full pull of every account (see PullMode). */
  ignoreWatermark?: boolean;
  onProgress?: () => void;
  beforeCommit?: () => void | Promise<void>;
}): Promise<{ row: ConnectionWithLinker; transactions: SyncResult }> {
  const { userId, connectionId, aggregator } = input;
  const row = await getConnectionByUser(userId, connectionId);
  if (!row) throw new HttpError(404, 'connection not found');
  const transactions = await syncConnectionTransactions({
    userId,
    connectionId: row.id,
    aggregator,
    ...(input.ignoreWatermark !== undefined ? { ignoreWatermark: input.ignoreWatermark } : {}),
    ...(input.onProgress ? { onProgress: input.onProgress } : {}),
    ...(input.beforeCommit ? { beforeCommit: input.beforeCommit } : {}),
  });
  let updated = await getConnectionByUser(userId, row.id);
  // Backfill the bank's display name on every sync: rows registered before
  // name capture existed (or whose provider reported none at connect time)
  // rename on their next successful sync — the provider's connector name is
  // the identity, not the generic provider key.
  if (updated && updated.institution == null) {
    const institution = await aggregator.fetchInstitution(row.external_id).catch(() => null);
    if (institution) updated = await withLinkedBy(await setConnectionInstitution(row.id, institution));
  }
  return { row: updated ?? row, transactions };
}
