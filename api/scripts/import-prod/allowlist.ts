/**
 * What a replica copy contains: one entry per production table, either copied
 * (with the scope that ties its rows to the one budget) or skipped (with the
 * reason). Nothing is read from production that is not named here.
 *
 * `assertSchemaClassified` closes the other direction: every public table of
 * the local schema must appear in one of the two lists, so a table added by a
 * later migration fails the import until someone decides what happens to it.
 */

/**
 * How the copied rows are tied to the one budget. `users` is the one table read
 * the other way round: by the ids its `userRefs` columns reference.
 */
export type Scope =
  /** Every row whose `budget_id` is the budget. */
  | 'budget'
  /** The budget row itself (`id`). */
  | 'budget-id'
  /** The budget's bank connections (`connections` has no `budget_id`). */
  | 'budget-connections'
  /** Rows keyed by one of the budget's accounts (`account_id`). */
  | 'budget-accounts';

/**
 * The `where` that limits a copied table to the budget, `$1` bound to its id.
 * The reader runs it and the report prints it, so what a run claims to copy is
 * the query it actually ran.
 */
export const SCOPE_WHERE: Readonly<Record<Scope, string>> = {
  budget: 'budget_id = $1::uuid',
  'budget-id': 'id = $1::uuid',
  'budget-connections': 'id in (select connection_id from public.accounts where budget_id = $1::uuid)',
  'budget-accounts': 'account_id in (select id from public.accounts where budget_id = $1::uuid)',
};

export interface CopiedTable {
  table: string;
  scope: Scope;
  /**
   * Columns left out on purpose. One whose own foreign key points at a table
   * the copy does not carry, and one the local write regenerates: the copy adds
   * a member row for this machine's dev user, which has no production
   * member-since date, so every member row takes the local default and the
   * table stays byte-identical between two runs.
   */
  omit?: readonly string[];
  /**
   * Columns holding a `users.id`. They decide which people the copy needs and
   * are the columns the sink rewrites when a person already exists locally
   * under another id (same email).
   */
  userRefs?: readonly string[];
}

export interface SkippedTable {
  table: string;
  reason: string;
}
/**
 * Copy order is insert order (parent first): the sink writes the plan in this
 * order and deletes it reversed, inside one transaction. Cycles between
 * nullable columns are broken by the sink (see CYCLE_COLUMNS there).
 */
export const COPIED: readonly CopiedTable[] = [
  { table: 'budgets', scope: 'budget-id', userRefs: ['owner_user_id'] },
  { table: 'budget_members', scope: 'budget', omit: ['added_at'], userRefs: ['user_id'] },
  { table: 'connections', scope: 'budget-connections', userRefs: ['user_id'] },
  // The bank identity the imported rows hang off; no credentials (see SKIPPED).
  { table: 'accounts', scope: 'budget', userRefs: ['user_id'] },
  { table: 'category_groups', scope: 'budget' },
  { table: 'category_bundles', scope: 'budget' },
  { table: 'categories', scope: 'budget', userRefs: ['user_id'] },
  { table: 'payees', scope: 'budget' },
  { table: 'payee_renaming_rules', scope: 'budget' },
  { table: 'payee_locations', scope: 'budget' },
  // Before `transactions`: transactions.repeat_rule_id references it.
  { table: 'txn_repeat_rules', scope: 'budget' },
  { table: 'scheduled_transactions', scope: 'budget' },
  { table: 'transactions', scope: 'budget' },
  { table: 'subtransactions', scope: 'budget' },
  { table: 'scheduled_subtransactions', scope: 'budget' },
  { table: 'connection_transactions', scope: 'budget' },
  // Keyed by account: one row per copied account, so it needs the accounts.
  { table: 'connection_account_backfill', scope: 'budget-accounts' },
  { table: 'transfer_links', scope: 'budget' },
  { table: 'transfer_marks', scope: 'budget' },
  { table: 'transfer_hints', scope: 'budget' },
  { table: 'transfer_payee_former_names', scope: 'budget' },
  { table: 'category_targets', scope: 'budget' },
  { table: 'assignments', scope: 'budget' },
  { table: 'month_notes', scope: 'budget' },
  { table: 'category_notes', scope: 'budget' },
  { table: 'rename_rule_applies', scope: 'budget', userRefs: ['user_id'] },
  { table: 'rename_rule_apply_rows', scope: 'budget' },
  // Categorize engine state, so the local app shows what production shows.
  { table: 'categorize_settings', scope: 'budget' },
  // `last_run_id` references jobs.job_runs, which the copy does not carry.
  { table: 'categorize_attempts', scope: 'budget', omit: ['last_run_id'] },
  { table: 'categorize_decisions', scope: 'budget', userRefs: ['user_id'] },
  { table: 'categorize_transfer_refusals', scope: 'budget', userRefs: ['user_id'] },
  { table: 'category_suggestions', scope: 'budget' },
];

/** Read last, by the ids the copied rows reference. */
export const USERS_TABLE = 'users';

export const SKIPPED: readonly SkippedTable[] = [
  {
    table: 'connection_credentials',
    reason:
      'secrets: bank access tokens/ciphertext and the key they are sealed with stay in production; the local copy cannot sync, which is the point',
  },
  {
    table: 'jev_keys',
    reason: 'secrets: the Jev (AI) API key belongs to the user, not the budget; the local app uses its own',
  },
  { table: 'user_passwords', reason: 'auth: credentials of the copied users; the local app signs in as its own dev user' },
  { table: 'user_profile', reason: 'not budget data: the user profile of the copied users (other apps own it)' },
  { table: 'user_avatars', reason: 'not budget data: avatar of the copied users' },
  { table: 'app_settings', reason: 'not budget data: app-wide settings' },
  { table: 'feature_overrides', reason: 'not budget data: per-user feature flags' },
  { table: 'auth_login_throttle', reason: 'auth: sign-in throttling state' },
  { table: 'oauth_clients', reason: 'auth: OAuth client registry' },
  { table: 'oauth_codes', reason: 'auth: short-lived authorization codes' },
  { table: 'oauth_grants', reason: 'auth: OAuth grants of the copied users' },
  { table: 'oauth_refresh_tokens', reason: 'auth: refresh tokens of the copied users' },
  {
    table: 'connection_events',
    reason:
      'provider webhook dedupe ledger with 30-day retention, not budget data; a local row would only suppress a webhook this machine never receives',
  },
  {
    table: 'categorize_run_progress',
    reason:
      'run_id references jobs.job_runs (NOT NULL): the local database has no such run, so a copied progress row could only point at a run that does not exist',
  },
  { table: 'channels', reason: 'not budget data: ourtube channel cache' },
  { table: 'videos', reason: 'not budget data: ourtube video cache' },
  { table: 'seen', reason: 'not budget data: ourtube watch state' },
  { table: 'poll_state', reason: 'not budget data: ourtube poll cursor' },
  { table: 'food_catalog', reason: 'not budget data: health food catalog' },
  { table: 'food_catalog_source_state', reason: 'not budget data: health catalog sync state' },
  { table: 'food_portion', reason: 'not budget data: health catalog portions' },
  { table: 'log_entry', reason: 'not budget data: health log of the copied users' },
  { table: 'schema_migrations', reason: 'infra: the local migration ledger, owned by the local API' },
];

/** Lookup by table name; the array above stays the ordered source of truth. */
export const COPIED_BY_TABLE: Readonly<Record<string, CopiedTable>> = Object.fromEntries(
  COPIED.map((t) => [t.table, t]),
);

/** Tables the replica reader fetches, in insert order; `users` comes last. */
export function copiedTableNames(): string[] {
  return COPIED.map((t) => t.table);
}

/**
 * Fail when the local schema has a table the allowlist does not classify, or
 * when the allowlist names a table the schema does not have. Both directions
 * matter: the first is a table the copy might be silently missing, the second
 * is an allowlist that rotted after a rename or a drop.
 */
export function assertSchemaClassified(localTables: readonly string[]): void {
  if (localTables.includes(USERS_TABLE) === false) {
    throw new Error(`allowlist assumes the local schema has "${USERS_TABLE}", and it does not`);
  }
  const known = new Set<string>([USERS_TABLE, ...COPIED.map((t) => t.table), ...SKIPPED.map((t) => t.table)]);
  const local = new Set(localTables);
  const unclassified = localTables.filter((t) => known.has(t) === false).sort();
  const missing = [...known].filter((t) => local.has(t) === false).sort();
  const problems: string[] = [];
  if (unclassified.length > 0) {
    problems.push(
      `local table${unclassified.length === 1 ? '' : 's'} not in the copy allowlist (scripts/import-prod/allowlist.ts): ${unclassified.join(', ')}`,
    );
  }
  if (missing.length > 0) {
    problems.push(`allowlist names missing from the local schema: ${missing.join(', ')}`);
  }
  if (problems.length > 0) throw new Error(problems.join('; '));
}
