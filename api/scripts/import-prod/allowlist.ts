/**
 * The copy contract: one entry per production table, naming the exact columns
 * the copy reads and writes, the columns it deliberately does not carry, and
 * the values it writes itself. Nothing else is read from production.
 *
 * A column outside `columns ∪ omit ∪ rewritten` fails the run on either side
 * (`contractDrift`), so a migration that adds a column cannot fall out of the
 * copy silently: the allowlist has to say what happens to it. In the other
 * direction, `assertSchemaClassified` refuses a local table that is neither
 * copied nor skipped with a reason.
 */
export type Scope =
  /** Every row whose `budget_id` is the budget. */
  | 'budget'
  /** The budget row itself. */
  | 'budget-id'
  /** The budget's bank connections (`connections` has no `budget_id`). */
  | 'budget-connections'
  /** Rows keyed by one of the budget's accounts (`account_id`). */
  | 'budget-accounts'
  /** The `users` rows the copied rows reference, read by id instead. */
  | 'referenced-users';

/** A scope a budget query can express, bound to `$1` = the budget id. */
export type BudgetScope = Exclude<Scope, 'referenced-users'>;

/**
 * The `where` that limits a table to the budget on the replica. The reader runs
 * it and the report prints it, so what a run claims to copy is the query it
 * actually ran.
 */
export const SCOPE_WHERE: Readonly<Record<BudgetScope, string>> = {
  budget: 'budget_id = $1::text',
  'budget-id': 'id = $1::text',
  'budget-connections':
    'id in (select connection_id from public.accounts where budget_id = $1::text and connection_id is not null)',
  'budget-accounts': 'account_id in (select id from public.accounts where budget_id = $1::text)',
};

/**
 * Local copies of bank connections are written DISABLED, never live.
 *
 * Production's own state is `connected`, but a local `connected` row would be
 * swept and synced by this machine's worker, writing accounts and transactions
 * with LOCAL ids. An import has no business importing a live bank link, so both
 * sources write the same offline state and nothing ever polls it.
 */
export const LOCAL_CONNECTION_STATE = {
  status: 'disconnected',
  status_message: 'Imported from production: bank sync is disabled in this local copy',
} as const;

export interface CopiedTable {
  table: string;
  scope: Scope;
  /** Columns read from production and written locally, in production's order. */
  columns: readonly string[];
  /**
   * Columns production has that the copy does not carry: one whose own foreign
   * key points at a table the copy does not contain (`categorize_attempts
   * .last_run_id`), one the local write default-fills for a reason of its own,
   * and the identity column the local sequence renumbers.
   */
  omit?: readonly string[];
  /** Columns the copy writes itself, so production's value is never carried. */
  rewritten?: Readonly<Record<string, string | null>>;
  /**
   * Columns that identify one row, for the row-for-row check: each table's
   * primary key. `id` unless the table's key is composite.
   */
  rowKey?: readonly string[];
  /**
   * Columns holding a `users.id`. They decide which people the copy needs and
   * are the columns the sink rewrites when a person already exists locally
   * under another id (same email).
   */
  userRefs?: readonly string[];
  /** Read order, where it carries meaning (see `payee_renaming_rules.seq`). */
  orderBy?: string;
}

export interface SkippedTable {
  table: string;
  reason: string;
}

/**
 * Copy order is insert order (parent first): the sink writes the plan in this
 * order and deletes it reversed, inside one transaction. Cycles between
 * nullable columns are broken by the sink (see `CYCLE_COLUMNS` there).
 */
export const COPIED: ReadonlyArray<CopiedTable & { scope: BudgetScope }> = [
  {
    table: 'budgets',
    scope: 'budget-id',
    columns: [
      'id',
      'name',
      'created_at',
      'date_format',
      'currency_format',
      'last_modified_on',
      'owner_user_id',
      'archived_at',
    ],
    // A cache-bust counter any write bumps; the sink restores the snapshot's
    // value after the write and every comparison ignores it.
    omit: ['revision'],
    userRefs: ['owner_user_id'],
  },
  {
    table: 'budget_members',
    scope: 'budget',
    rowKey: ['budget_id', 'user_id'],
    columns: ['budget_id', 'user_id'],
    // The copy adds a member row for this machine's dev user, which has no
    // production member-since date, so every member row takes the local default
    // and the table stays byte-identical between two runs.
    omit: ['added_at'],
    userRefs: ['user_id'],
  },
  {
    table: 'connections',
    scope: 'budget-connections',
    columns: [
      'id',
      'user_id',
      'provider',
      'external_id',
      'client_user_id',
      'environment',
      'institution',
      'last_synced_at',
      'created_at',
      'updated_at',
      'sync_window_days',
      'key_source',
      'key_client_id',
    ],
    // The poll cursor and its failure counter are this machine's business: both
    // stay at their default (no next poll, zero failures) so nothing polls.
    omit: ['next_poll_at', 'poll_failures'],
    rewritten: {
      status: LOCAL_CONNECTION_STATE.status,
      status_message: LOCAL_CONNECTION_STATE.status_message,
      paused_from: null,
    },
    userRefs: ['user_id'],
  },
  {
    table: 'accounts',
    scope: 'budget',
    columns: [
      'id',
      'budget_id',
      'name',
      'type',
      'account_group',
      'on_budget',
      'cleared_balance',
      'uncleared_balance',
      'last_reconciled_at',
      'sort_order',
      'created_at',
      'closed',
      'note',
      'transfer_payee_id',
      'direct_import_linked',
      'direct_import_in_error',
      'debt_interest_rates',
      'debt_minimum_payments',
      'debt_escrow_amounts',
      'deleted',
      'connection_id',
      'external_account_id',
      'institution',
      'user_id',
      'currency',
    ],
    userRefs: ['user_id'],
  },
  {
    table: 'category_groups',
    scope: 'budget',
    columns: [
      'id',
      'budget_id',
      'name',
      'sort_order',
      'is_credit_card_payments',
      'created_at',
      'hidden',
      'internal',
      'deleted',
      'account_id',
    ],
  },
  {
    table: 'category_bundles',
    scope: 'budget',
    columns: ['id', 'budget_id', 'group_id', 'name', 'created_at'],
  },
  {
    table: 'categories',
    scope: 'budget',
    columns: [
      'id',
      'budget_id',
      'group_id',
      'name',
      'sort_order',
      'note',
      'created_at',
      'hidden',
      'internal',
      'deleted',
      'goal_type',
      'goal_needs_whole_amount',
      'goal_day',
      'goal_cadence',
      'goal_cadence_frequency',
      'goal_creation_month',
      'goal_target',
      'goal_target_date',
      'goal_snoozed_at',
      'user_id',
      'bundle_id',
      'account_id',
    ],
    userRefs: ['user_id'],
  },
  {
    table: 'payees',
    scope: 'budget',
    columns: [
      'id',
      'budget_id',
      'name',
      'created_at',
      'transfer_account_id',
      'deleted',
      'hidden',
      'default_category_id',
      'group_source',
      'transfer_rule',
      'transfer_rule_account_id',
    ],
  },
  {
    table: 'payee_renaming_rules',
    scope: 'budget',
    columns: ['id', 'budget_id', 'payee_id', 'match_type', 'condition', 'created_at', 'weight'],
    // A local identity column: leaving it out lets the local sequence hand out
    // 1..N in `seq` order, so the rules keep production's order, nothing
    // collides later and two runs stay identical.
    omit: ['seq'],
    orderBy: 'seq',
  },
  {
    table: 'payee_locations',
    scope: 'budget',
    columns: ['id', 'budget_id', 'payee_id', 'latitude', 'longitude', 'deleted', 'created_at'],
  },
  // Before `transactions`: transactions.repeat_rule_id references it.
  {
    table: 'txn_repeat_rules',
    scope: 'budget',
    columns: [
      'id',
      'budget_id',
      'account_id',
      'payee_id',
      'category_id',
      'memo',
      'amount',
      'frequency',
      'next_due_date',
      'month_last_day',
      'deleted',
      'created_at',
    ],
  },
  {
    table: 'scheduled_transactions',
    scope: 'budget',
    columns: [
      'id',
      'budget_id',
      'account_id',
      'date_first',
      'date_next',
      'frequency',
      'amount',
      'memo',
      'flag_color',
      'flag_name',
      'payee_id',
      'category_id',
      'transfer_account_id',
      'deleted',
      'created_at',
    ],
  },
  {
    table: 'transactions',
    scope: 'budget',
    columns: [
      'id',
      'budget_id',
      'account_id',
      'date',
      'category_id',
      'memo',
      'cleared',
      'approved',
      'flag_color',
      'repeat',
      'created_at',
      'amount',
      'payee_id',
      'flag_name',
      'transfer_account_id',
      'transfer_transaction_id',
      'reconciliation_transfer',
      'matched_transaction_id',
      'import_id',
      'import_payee_name',
      'import_payee_name_original',
      'debt_transaction_type',
      'deleted',
      'repeat_rule_id',
      'occurrence_date',
      'upcoming',
    ],
    // The parsed file line as JSON. Nothing reads it (`statement_rows` has its values); dropped in budget-wsl8.
    omit: ['metadata'],
  },
  // Who holds each account, the file line and the other party of imported rows.
  {
    table: 'account_identities',
    scope: 'budget',
    rowKey: ['account_id'],
    columns: [
      'account_id', 'budget_id', 'document', 'document_type', 'document_source', 'bank_code', 'ispb', 'bank_source', 'branch', 'branch_source',
      'account_number', 'account_number_source', 'holder_name', 'holder_name_source', 'created_at', 'updated_at',
    ],
  },
  {
    table: 'statement_rows',
    scope: 'budget',
    rowKey: ['transaction_id'],
    columns: [
      'transaction_id', 'budget_id', 'source', 'line_number', 'original_line', 'description', 'external_id', 'card', 'entry_type',
      'counterparty_name', 'counterparty_document', 'counterparty_agency', 'counterparty_account',
    ],
  },
  {
    table: 'transaction_other_parties',
    scope: 'budget',
    rowKey: ['transaction_id'],
    columns: [
      'transaction_id', 'budget_id', 'direction', 'name', 'document', 'document_type', 'bank_code', 'ispb', 'branch', 'account_number',
      'created_at', 'updated_at',
    ],
  },
  {
    table: 'subtransactions',
    scope: 'budget',
    columns: [
      'id',
      'budget_id',
      'transaction_id',
      'amount',
      'memo',
      'payee_id',
      'category_id',
      'transfer_account_id',
      'transfer_transaction_id',
      'deleted',
      'created_at',
    ],
  },
  {
    table: 'scheduled_subtransactions',
    scope: 'budget',
    columns: [
      'id',
      'budget_id',
      'scheduled_transaction_id',
      'amount',
      'memo',
      'payee_id',
      'category_id',
      'transfer_account_id',
      'deleted',
      'created_at',
    ],
  },
  // What the bank said about the imported rows, in the provider's own tables.
  {
    table: 'connection_transactions',
    scope: 'budget',
    rowKey: ['transaction_id'],
    columns: [
      'transaction_id',
      'provider',
      'external_transaction_id',
      'blocked',
      'updated_at',
      'raw_received_at',
      'budget_id',
      'bank_text',
      'synced_date',
      'synced_amount',
      'synced_memo',
      'synced_payee_name',
      'missing_since',
      'removed_by_sync',
    ],
    // The bank's object as JSON. Nothing reads it (the tables below have its values); dropped in budget-wsl8.
    omit: ['last_synced_payload', 'raw_payload'],
  },
  {
    table: 'pluggy_transactions',
    scope: 'budget',
    rowKey: ['transaction_id'],
    columns: [
      'transaction_id', 'budget_id', 'pluggy_account_id', 'pluggy_former_account_id', 'bank_time', 'day_order', 'type', 'status', 'description_raw', 'category',
      'pluggy_category_id', 'operation_type', 'operation_type_additional_info', 'provider_code', 'provider_transaction_ref', 'currency_code',
      'amount_in_account_currency', 'balance', 'payment_method', 'payment_reason', 'payment_reference_number', 'payment_receiver_reference',
      'payment_authentication_code', 'boleto_digitable_line', 'boleto_barcode', 'boleto_base_amount', 'boleto_penalty_amount',
      'boleto_interest_amount', 'boleto_discount_amount', 'merchant_name', 'merchant_legal_name', 'merchant_cnpj', 'merchant_cnae',
      'merchant_category', 'pluggy_created_at', 'pluggy_updated_at', 'own_name', 'own_document', 'own_document_type', 'own_bank_code',
      'own_ispb', 'own_branch', 'own_account_number',
    ],
  },
  {
    table: 'pluggy_card_transactions',
    scope: 'budget',
    rowKey: ['transaction_id'],
    columns: [
      'transaction_id', 'budget_id', 'card_number', 'pluggy_bill_id', 'bill_post_date', 'bill_forecast_date', 'transaction_date_time',
      'payment_type', 'payee_mcc', 'installment_number', 'total_installments', 'total_amount', 'purchase_date', 'other_credits_type',
      'other_credits_additional_info', 'fee_type', 'fee_type_additional_info',
    ],
  },
  {
    table: 'pluggy_transaction_parties',
    scope: 'budget',
    rowKey: ['transaction_id', 'role'],
    columns: [
      'transaction_id', 'budget_id', 'role', 'name', 'document', 'document_type', 'bank_code', 'ispb', 'branch', 'account_number',
      'sent_document', 'sent_bank_code', 'sent_ispb', 'sent_branch', 'sent_account_number',
    ],
  },
  {
    table: 'connection_account_backfill',
    scope: 'budget-accounts',
    rowKey: ['account_id'],
    columns: ['account_id', 'cursor', 'before_date', 'rows_pulled', 'created_at', 'updated_at'],
  },
  // The transfer matcher's state: links, decisions and hints.
  {
    table: 'transfer_links',
    scope: 'budget',
    rowKey: ['transaction_id'],
    columns: [
      'transaction_id',
      'budget_id',
      'peer_transaction_id',
      'method',
      'prev_payee_id',
      'prev_category_id',
      'prev_blocked',
      'prev_hint_account_id',
      'prev_transfer_account_id',
      'created_mirror',
      'created_at',
    ],
  },
  {
    table: 'transfer_marks',
    scope: 'budget',
    rowKey: ['transaction_id'],
    columns: ['transaction_id', 'budget_id', 'state', 'created_at', 'released', 'previous'],
  },
  {
    table: 'transfer_hints',
    scope: 'budget',
    rowKey: ['transaction_id'],
    columns: ['transaction_id', 'budget_id', 'account_id', 'created_at'],
  },
  {
    table: 'transfer_payee_former_names',
    scope: 'budget',
    rowKey: ['payee_id', 'name'],
    columns: ['payee_id', 'budget_id', 'name', 'created_at'],
  },
  {
    table: 'category_targets',
    scope: 'budget',
    columns: [
      'id',
      'budget_id',
      'category_id',
      'kind',
      'amount_cents',
      'config',
      'created_at',
      'updated_at',
      'snooze_month',
    ],
  },
  {
    table: 'assignments',
    scope: 'budget',
    columns: ['id', 'budget_id', 'month', 'category_id', 'budgeted'],
  },
  {
    table: 'month_notes',
    scope: 'budget',
    rowKey: ['budget_id', 'month'],
    columns: ['budget_id', 'month', 'note', 'deleted'],
  },
  {
    table: 'category_notes',
    scope: 'budget',
    rowKey: ['budget_id', 'category_id', 'month'],
    columns: ['budget_id', 'category_id', 'month', 'note'],
  },
  {
    table: 'rename_rule_applies',
    scope: 'budget',
    columns: ['id', 'budget_id', 'rule_id', 'user_id', 'created_at', 'reverted_at'],
    userRefs: ['user_id'],
  },
  {
    table: 'rename_rule_apply_rows',
    scope: 'budget',
    rowKey: ['apply_id', 'transaction_id'],
    columns: [
      'apply_id',
      'transaction_id',
      'budget_id',
      'previous_payee_id',
      'payee_id',
      'previous_hint_account_id',
      'hint_account_id',
    ],
  },
  // The categorize engine's state, so the local app shows what production shows.
  {
    table: 'categorize_settings',
    scope: 'budget',
    rowKey: ['budget_id'],
    columns: ['budget_id', 'confidence_threshold', 'updated_at'],
  },
  {
    table: 'categorize_attempts',
    scope: 'budget',
    rowKey: ['transaction_id'],
    columns: [
      'transaction_id',
      'budget_id',
      'outcome',
      'error_kind',
      'attempts',
      'model',
      'input_fingerprint',
      'last_attempt_at',
      'hour_calls',
      'hour_started_at',
    ],
    // Points at `jobs.job_runs`: the job schema is the worker's own ledger and
    // is not copied, so the pointer cannot be satisfied locally.
    omit: ['last_run_id'],
  },
  {
    table: 'categorize_decisions',
    scope: 'budget',
    rowKey: ['transaction_id'],
    columns: [
      'transaction_id',
      'budget_id',
      'category_id',
      'user_id',
      'created_at',
      'kind',
      'transfer_account_id',
      'prev_marks',
    ],
    userRefs: ['user_id'],
  },
  {
    table: 'categorize_transfer_refusals',
    scope: 'budget',
    rowKey: ['transaction_id', 'transfer_account_id'],
    columns: ['transaction_id', 'budget_id', 'transfer_account_id', 'user_id', 'created_at'],
    userRefs: ['user_id'],
  },
  {
    table: 'category_suggestions',
    scope: 'budget',
    rowKey: ['transaction_id', 'rank'],
    columns: [
      'transaction_id',
      'budget_id',
      'rank',
      'category_id',
      'confidence',
      'reason',
      'source',
      'provider',
      'model',
      'status',
      'created_at',
      'updated_at',
      'input_fingerprint',
      'transfer_account_id',
    ],
  },
  // What a person did and can take back. The app also reads these to show it: who merged a payee, which duplicates were answered.
  // Before `payee_merges`: payee_merges.group_run_id references it.
  {
    table: 'payee_group_steps',
    scope: 'budget',
    rowKey: ['run_id'],
    columns: ['run_id', 'budget_id', 'receipt', 'created_at'],
  },
  {
    table: 'payee_merges',
    scope: 'budget',
    columns: [
      'id',
      'budget_id',
      'target_id',
      'target_name_before',
      'target_name_after',
      'target_answer_before',
      'target_answer_after',
      'sources',
      'merged_transactions',
      'merged_deleted_transactions',
      'answer_outcome',
      'answer_conflict',
      'rules_created',
      'rules_moved',
      'rule_conditions',
      'created_at',
      'reverted_at',
      'source',
      'group_run_id',
    ],
  },
  {
    table: 'payee_merge_transactions',
    scope: 'budget',
    rowKey: ['merge_id', 'transaction_id'],
    columns: ['merge_id', 'transaction_id', 'budget_id', 'source_payee_id'],
  },
  {
    table: 'payee_merge_rows',
    scope: 'budget',
    rowKey: ['merge_id', 'table_name', 'row_id'],
    columns: ['merge_id', 'budget_id', 'table_name', 'row_id', 'source_payee_id'],
  },
  {
    table: 'payee_merge_rules',
    scope: 'budget',
    rowKey: ['merge_id', 'rule_id'],
    columns: ['merge_id', 'budget_id', 'rule_id', 'action', 'source_payee_id', 'match_type', 'condition'],
  },
  // The merges and categories suggested for payees, still to be answered.
  {
    table: 'payee_review',
    scope: 'budget',
    rowKey: ['budget_id'],
    columns: ['budget_id', 'merges', 'categories'],
  },
  {
    table: 'transfer_assignments',
    scope: 'budget',
    columns: [
      'id',
      'budget_id',
      'account_id',
      'rule_id',
      'rule_created',
      'created_at',
      'undone_at',
      'payee_id',
      'category_id',
      'identity_kind',
    ],
  },
  {
    table: 'transfer_assignment_rows',
    scope: 'budget',
    rowKey: ['assignment_id', 'transaction_id'],
    columns: [
      'assignment_id',
      'transaction_id',
      'budget_id',
      'prev_mark',
      'prev_hint_account_id',
      'prev_category_id',
      'counterpart_id',
      'prev_counterpart_hint_account_id',
      'prev_account_id',
      'prev_amount',
      'prev_counterpart_account_id',
      'prev_counterpart_payee_id',
    ],
  },
  {
    table: 'duplicate_steps',
    scope: 'budget',
    columns: [
      'id',
      'budget_id',
      'kind',
      'reconciliation_id',
      'bank_transaction_id',
      'other_transaction_id',
      'snapshot',
      'created_at',
      'undone_at',
      'written_memo',
      'written_flag_color',
      'written_flag_name',
      'out_category_to',
      'in_category_to',
      'bank_in_transaction_id',
      'written_in_memo',
      'written_in_flag_color',
      'written_in_flag_name',
    ],
  },
];

/** The columns that identify one row of `table` in the copy (its primary key). */
export function rowKeyOf(copied: CopiedTable): readonly string[] {
  return copied.rowKey ?? ['id'];
}

/** The people the copied rows reference, read by id rather than by budget. */
export const USERS: CopiedTable = {
  table: 'users',
  scope: 'referenced-users',
  columns: [
    'id',
    'google_sub',
    'email',
    'name',
    'status',
    'created_at',
    'last_seen_at',
    'avatar_seed',
    'avatar_version',
    'signed_in_at',
  ],
  // Admin is a privilege of production's own deployment: a person copied into a
  // local database is a plain user there.
  rewritten: { role: 'user' },
};

export const USERS_TABLE = USERS.table;

export const SKIPPED: readonly SkippedTable[] = [
  { table: 'rename_rule_conversions', reason: 'how a field rule removed in the last hour was written (migration 0022); nothing in a copy asks for it' },
  { table: 'rename_rule_shadow', reason: 'counts of rows judged in production (migration 0027); the local copy judges its own' },
  {
    table: 'connection_credentials',
    reason:
      'secrets: bank access tokens/ciphertext and the key they are sealed with stay in production; the local copy cannot sync, which is the point',
  },
  {
    table: 'jev_keys',
    reason: 'secrets: the Jev (AI) API key belongs to the user who stored it, not to a debugging copy',
  },
  {
    table: 'app_settings',
    reason: 'not budget data: deployment settings',
  },
  {
    table: 'auth_login_throttle',
    reason: 'not budget data: production sign-in rate limiting',
  },
  {
    table: 'connection_events',
    reason: 'not budget data: the webhook dedupe ledger (30-day retention), never read by the app',
  },
  {
    table: 'categorize_run_progress',
    reason: 'points at jobs.job_runs (NOT NULL), and the job ledger is the worker\'s own: a copied row could not satisfy the key',
  },
  {
    table: 'oauth_clients',
    reason: 'not budget data: production OAuth registrations',
  },
  {
    table: 'oauth_codes',
    reason: 'not budget data: production OAuth codes in flight',
  },
  {
    table: 'oauth_grants',
    reason: 'not budget data: production sign-ins',
  },
  {
    table: 'oauth_refresh_tokens',
    reason: 'not budget data: production sign-ins',
  },
  {
    table: 'feature_overrides',
    reason: 'not budget data: production feature flags',
  },
  {
    table: 'user_passwords',
    reason: 'secrets: password hashes stay in production',
  },
  {
    table: 'user_avatars',
    reason: 'not budget data: avatar blobs',
  },
  { table: 'one_time_jobs', reason: 'what the worker of one database has done once: copied, the local worker would skip work its own rows still need. The import writes one record itself: that the bank columns of the budget are filled, when the source has it' },
  { table: 'schema_migrations', reason: 'infra: the local migration ledger, owned by the local API' },
];

/** Lookup by table name; the array above stays the ordered source of truth. */
export const COPIED_BY_TABLE: Readonly<Record<string, CopiedTable>> = Object.fromEntries(
  [...COPIED, USERS].map((t) => [t.table, t]),
);

/** The tables the reader fetches by budget, in insert order. */
export function copiedTableNames(): string[] {
  return COPIED.map((t) => t.table);
}

/**
 * Every column the copy knows about for one table: the ones it carries, the
 * ones it writes itself and the ones it leaves alone. A schema column outside
 * this set is drift.
 */
export function contractColumns(copied: CopiedTable): string[] {
  return [...copied.columns, ...Object.keys(copied.rewritten ?? {}), ...(copied.omit ?? [])];
}

/**
 * A schema's columns against the contract, in both directions: a column the
 * contract does not classify, and a contracted column the schema lacks. The
 * message names the side, so an older replica and a stale local database read
 * differently.
 */
export function contractDrift(via: 'replica' | 'local', table: string, actual: readonly string[]): string[] {
  const copied = COPIED_BY_TABLE[table];
  if (copied === undefined) return [`${via}: ${table} is not in the copy allowlist (scripts/import-prod/allowlist.ts)`];
  const known = new Set(contractColumns(copied));
  const present = new Set(actual);
  const problems: string[] = [];
  for (const column of actual) {
    if (known.has(column)) continue;
    problems.push(
      `${via}.public.${table}.${column}: not in the copy contract; list it under columns or omit in scripts/import-prod/allowlist.ts`,
    );
  }
  const missing =
    via === 'replica' ? 'the replica is older than this importer' : 'the local database is missing a migration';
  for (const column of known) {
    if (present.has(column)) continue;
    problems.push(`${via}.public.${table}.${column}: missing from the schema; ${missing}`);
  }
  return problems;
}

/**
 * Fail when the local schema has a table the allowlist does not classify, or
 * when the allowlist names a table the schema does not have. Both directions
 * matter: the first is a table the copy might be silently missing, the second
 * is an allowlist that rotted after a rename or a drop.
 */
export function assertSchemaClassified(localTables: readonly string[]): void {
  if (localTables.includes(USERS_TABLE) === false) {
    throw new Error(`the local schema has no public.${USERS_TABLE}; the copy needs it`);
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
