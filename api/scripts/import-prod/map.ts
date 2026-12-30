/**
 * Pure mapping: production API wire rows -> an idempotent, dependency-ordered
 * plan of local-DB INSERT rows. No I/O, no env, no pg. Unit-tested.
 *
 * The plan expresses everything the API can serve. Tables the API cannot read
 * (see GAP_TABLES in ./index.ts) are left out on purpose and reported there.
 */
import type {
  AccountWire,
  ImportWire,
  ProdSnapshot,
  TransactionWire,
} from './source';
import type { ReplicaSnapshot } from './source-replica';

import { payeeAnswerColumns } from '@shared/domain/payees';

import { COPIED_BY_TABLE } from './allowlist';

import { createHash } from 'node:crypto';

/** "YYYY-MM-DD" (or "YYYY-MM") -> YYYYMM, the app's month key. */
export function monthKey(date: string): number {
  const [y, m] = date.split('-');
  return Number(y) * 100 + Number(m);
}

/** YYYYMM -> "YYYY-MM-01", the first-of-month wire format. */
export function monthToDate(key: number): string {
  const y = Math.floor(key / 100);
  const m = key % 100;
  return `${y}-${String(m).padStart(2, '0')}-01`;
}

/** The contract carries milliunits; the table stores whole cents (`amount_cents`). */
export function targetAmountCents(amountMilli: number): number {
  return Math.round(amountMilli / 10);
}

/**
 * The transactions list adds DERIVED installment rows with a synthetic id
 * (`installment:<source>:<n>`) and an `installment` marker; they are computed,
 * not stored, and would corrupt the copy with an id that is not one. Only
 * stored rows (real ids) are copied.
 */
export function isStoredTransaction(t: TransactionWire): boolean {
  return !('installment' in t);
}

const json = (v: unknown): string | null => (v == null ? null : JSON.stringify(v));

/**
 * Local copies of bank connections are written DISABLED, never live.
 *
 * Production's own state is `connected`, but a local `connected` row with the
 * shared provider keys present would be swept and synced — and a sync writes
 * accounts and transactions into the copy (and calls the bank). `paused` is not
 * safe either: the pause-normalising pass resumes a paused row as soon as its
 * keys are usable, which is exactly the case locally. `disconnected` is the
 * state no sweep selects and every sync path refuses (`connectionsSyncWork`),
 * so the copy stays a snapshot until someone reconnects it by hand.
 */
export const LOCAL_CONNECTION_STATE = {
  status: 'disconnected',
  status_message: 'Imported from production: bank sync is disabled in this local copy',
} as const;

/**
 * A deterministic id from stable parts, so a table whose wire row carries no
 * id (`assignments`, `category_targets`) gets the same id on every run: the
 * second import must be a no-op, and a random default would rewrite the row.
 * The id format (shared/src/id.ts) from 8 bytes of a hash instead of 8 random ones.
 */
export function stableId(...parts: ReadonlyArray<string>): string {
  return createHash('sha256').update(parts.join('\u0000')).digest().subarray(0, 8).toString('base64url');
}

interface UserRef {
  user_id: string;
  email: string | null;
  name: string | null;
  avatar: { seed: string; image_version: number | null };
}

/** One `users` row per referenced user id; members keep their profile, `extraIds` get a minimal FK row. */
export function buildUsersRows(
  members: ReadonlyArray<UserRef>,
  extraIds: ReadonlyArray<string | null>,
): ReadonlyArray<Readonly<Record<string, unknown>>> {
  const seen = new Set<string>();
  const rows: Array<Readonly<Record<string, unknown>>> = [];
  for (const m of members) {
    if (seen.has(m.user_id)) continue;
    seen.add(m.user_id);
    rows.push({
      id: m.user_id,
      email: m.email,
      name: m.name,
      avatar_seed: m.avatar.seed,
      avatar_version: m.avatar.image_version ?? 0,
    });
  }
  for (const id of extraIds) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    rows.push({ id, email: null, name: null, avatar_seed: null, avatar_version: 0 });
  }
  return rows;
}

export interface PreparedTable {
  /** Safe identifier, from a fixed set. */
  table: string;
  rows: ReadonlyArray<Readonly<Record<string, unknown>>>;
}

/** A reference the API could not serve, so the copied row had to point nowhere (or go). */
export interface DroppedRef {
  table: string;
  column: string;
  /** Rows kept with the column set to NULL (the column is nullable). */
  nulled: number;
  /** Rows left out because the column is NOT NULL and its target is not servable. */
  dropped: number;
}

/** Which planned table a reference points into. */
type RefSource =
  | 'users'
  | 'accounts'
  | 'categories'
  | 'category_groups'
  | 'category_bundles'
  | 'payees'
  | 'transactions'
  | 'txn_repeat_rules'
  | 'connections';

interface RefSpec {
  column: string;
  ref: RefSource;
  /** NULL allowed: an unservable target blanks the column; otherwise the row goes. */
  nullable: boolean;
}

/**
 * Every cross-row reference the plan writes. The deployed API filters
 * soft-deleted rows out of every read, so a live row can point at a row the
 * snapshot does not contain (a transaction still linked to a deleted category,
 * a payee whose account was deleted). `pruneDanglingRefs` blanks such a
 * reference when the column allows NULL and drops the row when it does not,
 * so the copy stays a faithful subset of what production serves.
 */
const REFS: Record<string, RefSpec[]> = {
  budgets: [{ column: 'owner_user_id', ref: 'users', nullable: false }],
  budget_members: [{ column: 'user_id', ref: 'users', nullable: false }],
  category_bundles: [{ column: 'group_id', ref: 'category_groups', nullable: false }],
  categories: [
    { column: 'group_id', ref: 'category_groups', nullable: false },
    { column: 'bundle_id', ref: 'category_bundles', nullable: true },
  ],
  connections: [{ column: 'user_id', ref: 'users', nullable: false }],
  accounts: [
    { column: 'transfer_payee_id', ref: 'payees', nullable: true },
    { column: 'connection_id', ref: 'connections', nullable: true },
  ],
  payees: [
    { column: 'transfer_account_id', ref: 'accounts', nullable: true },
    { column: 'transfer_rule_account_id', ref: 'accounts', nullable: true },
  ],
  payee_renaming_rules: [{ column: 'payee_id', ref: 'payees', nullable: false }],
  txn_repeat_rules: [
    { column: 'account_id', ref: 'accounts', nullable: false },
    { column: 'payee_id', ref: 'payees', nullable: true },
    { column: 'category_id', ref: 'categories', nullable: true },
  ],
  transactions: [
    { column: 'account_id', ref: 'accounts', nullable: false },
    { column: 'payee_id', ref: 'payees', nullable: true },
    { column: 'category_id', ref: 'categories', nullable: true },
    { column: 'transfer_account_id', ref: 'accounts', nullable: true },
    { column: 'transfer_transaction_id', ref: 'transactions', nullable: true },
    { column: 'matched_transaction_id', ref: 'transactions', nullable: true },
    { column: 'repeat_rule_id', ref: 'txn_repeat_rules', nullable: true },
  ],
  subtransactions: [
    { column: 'payee_id', ref: 'payees', nullable: true },
    { column: 'category_id', ref: 'categories', nullable: true },
    { column: 'transfer_account_id', ref: 'accounts', nullable: true },
    { column: 'transfer_transaction_id', ref: 'transactions', nullable: true },
  ],
  // The provider record of an imported row: its transaction must be in the plan.
  ...Object.fromEntries(
    ['connection_transactions', 'statement_rows', 'transaction_other_parties', 'pluggy_transactions', 'pluggy_card_transactions', 'pluggy_transaction_parties'].map(
      (table): [string, RefSpec[]] => [table, [{ column: 'transaction_id', ref: 'transactions', nullable: false }]],
    ),
  ),
  category_targets: [{ column: 'category_id', ref: 'categories', nullable: false }],
  assignments: [{ column: 'category_id', ref: 'categories', nullable: false }],
  category_notes: [{ column: 'category_id', ref: 'categories', nullable: false }],
};

/** Plan tables that own an id set the reference specs point into. */
const SOURCE_BY_TABLE: Record<string, RefSource | undefined> = {
  category_groups: 'category_groups',
  category_bundles: 'category_bundles',
  categories: 'categories',
  connections: 'connections',
  accounts: 'accounts',
  payees: 'payees',
  txn_repeat_rules: 'txn_repeat_rules',
  transactions: 'transactions',
};

const idsOf = (rows: ReadonlyArray<Readonly<Record<string, unknown>>>): Set<string> =>
  new Set(rows.map((r) => r.id).filter((v): v is string => typeof v === 'string'));

function pruneRefs(
  table: string,
  rows: ReadonlyArray<Readonly<Record<string, unknown>>>,
  sets: Record<RefSource, Set<string>>,
  drops: DroppedRef[],
): ReadonlyArray<Readonly<Record<string, unknown>>> {
  let out = rows;
  for (const spec of REFS[table] ?? []) {
    const valid = sets[spec.ref];
    const kept: Readonly<Record<string, unknown>>[] = [];
    let nulled = 0;
    let dropped = 0;
    for (const row of out) {
      const value = row[spec.column];
      if (typeof value !== 'string' || valid.has(value)) {
        kept.push(row);
      } else if (spec.nullable) {
        kept.push({ ...row, [spec.column]: null });
        nulled += 1;
      } else {
        dropped += 1;
      }
    }
    if (nulled > 0 || dropped > 0) drops.push({ table, column: spec.column, nulled, dropped });
    out = kept;
  }
  return out;
}

/**
 * Blank or drop references whose target the snapshot does not contain. Tables
 * are visited in plan order and each one's id set is refreshed afterwards, so a
 * row dropped here also releases the rows that pointed at it.
 */
export function pruneDanglingRefs(
  users: ReadonlyArray<Readonly<Record<string, unknown>>>,
  tables: readonly PreparedTable[],
  knownUserIds: readonly string[] = [],
): { tables: PreparedTable[]; drops: DroppedRef[] } {
  const drops: DroppedRef[] = [];
  const userSet = idsOf(users);
  for (const id of knownUserIds) userSet.add(id);
  const sets: Record<RefSource, Set<string>> = {
    users: userSet,
    category_groups: new Set(),
    category_bundles: new Set(),
    categories: new Set(),
    accounts: new Set(),
    payees: new Set(),
    transactions: new Set(),
    txn_repeat_rules: new Set(),
    connections: new Set(),
  };
  for (const t of tables) {
    const source = SOURCE_BY_TABLE[t.table];
    if (!source) continue;
    for (const id of idsOf(t.rows)) sets[source].add(id);
  }
  const pruned = tables.map((t) => {
    const rows = pruneRefs(t.table, t.rows, sets, drops);
    const source = SOURCE_BY_TABLE[t.table];
    if (source) sets[source] = idsOf(rows);
    return { table: t.table, rows };
  });
  return { tables: pruned, drops };
}

type OriginalTable = 'statement_rows' | 'transaction_other_parties' | 'pluggy_transactions' | 'pluggy_card_transactions' | 'pluggy_transaction_parties';

/** The rows of the tables a `BankRecord` comes from (`listBankRecords` in api/src/budget/store/bank-fields.ts), read back from it. */
function originalRows(imports: readonly ImportWire[], budgetId: string): Record<OriginalTable, Record<string, unknown>[]> {
  const out: Record<OriginalTable, Record<string, unknown>[]> = {
    statement_rows: [],
    transaction_other_parties: [],
    pluggy_transactions: [],
    pluggy_card_transactions: [],
    pluggy_transaction_parties: [],
  };
  for (const { transaction_id, import: i, bank_record: record } of imports) {
    if (!record) continue;
    // Every row names every column: the writer takes them from the first one. The two of the other party the API does not serve stay out.
    const add = (table: OriginalTable, values: object | null, more: object = {}) => {
      if (values === null) return;
      const columns = COPIED_BY_TABLE[table]!.columns.filter((column) => column !== 'created_at' && column !== 'updated_at');
      out[table].push({ ...Object.fromEntries(columns.map((column) => [column, null])), ...values, ...more, transaction_id, budget_id: budgetId });
    };
    add('statement_rows', record.file);
    add('transaction_other_parties', record.other_party);
    if (i?.provider !== 'pluggy') continue;
    // The side the sign gives us, as the app itself stores it while the holder of the account is not known.
    const own = (i.last_synced_payload.amount ?? 0) >= 0 ? record.receiver : record.payer;
    const read = Object.entries(own ?? {}).filter(([column]) => !column.startsWith('sent_'));
    add('pluggy_transactions', record.bank, Object.fromEntries(read.map(([column, value]) => [`own_${column}`, value])));
    add('pluggy_card_transactions', record.card);
    add('pluggy_transaction_parties', record.payer, { role: 'payer' });
    add('pluggy_transaction_parties', record.receiver, { role: 'receiver' });
  }
  return out;
}

/**
 * `transactions.metadata` of a statement row, which the API does not serve, from the typed copy it does: the reverse of
 * `statementRowOf` (api/src/budget/domain/statement-row.ts). It has every value a converted rule can read, as the file wrote it.
 */
function statementMetadata(record: ImportWire['bank_record']): string | null {
  const file = record?.file;
  if (!file) return null;
  const { counterparty_name: name, counterparty_document: document, counterparty_agency: agency, counterparty_account: account } = file;
  return json({
    source: file.source,
    line: file.line_number,
    id: file.external_id,
    description: file.description,
    card: file.card,
    type: file.entry_type,
    ...(name ?? document ?? agency ?? account ? { counterparty: { name, document, agency, account } } : {}),
  });
}

export interface ImportPlan {
  budgetId: string;
  /** Production's `budgets.revision`, restored after the revision trigger fires. */
  budgetRevision: number;
  /** The users table rows, ordered first (parentless). */
  users: ReadonlyArray<Readonly<Record<string, unknown>>>;
  /** Remaining tables, parent-first. */
  tables: PreparedTable[];
  /**
   * The local-only people added as members so the copy is visible to them (the
   * auth-disabled API resolves every request to `dev@localhost`). Empty when the
   * local database has no such user yet.
   */
  localMemberIds: string[];
  /** References removed because their target row is not servable (soft-deleted rows). */
  drops: DroppedRef[];
}

/** People the local API resolves to but production does not have on the budget. */
export interface PlanOptions {
  /** `users.id` rows of the local database that must see the copy (members). */
  extraMemberIds?: readonly string[];
}
/**
 * Build the plan. Throws on an account id referenced by a payee that is not in
 * the snapshot, and on a production member the API did not serve.
 */
export function buildPlan(snapshot: ProdSnapshot, options: PlanOptions = {}): ImportPlan {
  const { budget, members, groups, bundles, categories, targets, accounts, payees, transactions, assignments, repeatRules, monthNotes, categoryNotes, connections, imports } =
    snapshot;
  const budgetId = budget.id;
  const ownerId = budget.owner.user_id;

  const users = buildUsersRows(members, [
    ...accounts.map((a) => a.user_id),
    ...categories.map((c) => c.user_id),
    ownerId,
  ]);

  const referencedConnectionIds = new Set(accounts.map((a) => a.connection_id).filter((id): id is string => id != null));
  const budgetConnections = connections.filter((c) => referencedConnectionIds.has(c.id));

  const storedTransactions = transactions.filter(isStoredTransaction);

  const connectionTransactions = imports.flatMap(({ transaction_id, import: i, bank_record: record }) =>
    i === null
      ? []
      : [
          {
            transaction_id,
            budget_id: budgetId,
            provider: i.provider,
            external_transaction_id: i.bank_transaction_id,
            bank_text: record?.text ?? null,
            synced_date: i.last_synced_payload.date,
            synced_amount: i.last_synced_payload.amount,
            synced_memo: i.last_synced_payload.memo,
            synced_payee_name: i.last_synced_payload.payee,
            last_synced_payload: json(i.last_synced_payload),
            raw_payload: json(i.raw),
            raw_received_at: i.raw_received_at,
            // `edited` = the person changed the row, which blocks the sync from overwriting it.
            blocked: i.state === 'edited',
            updated_at: i.updated_at,
          },
        ],
  );
  const originals = originalRows(imports, budgetId);
  const recordOf = new Map(imports.map((i) => [i.transaction_id, i.bank_record]));

  const renameRules = payees.flatMap((p) =>
    (p.rename_rules ?? []).map((r) => ({
      id: r.id,
      budget_id: budgetId,
      payee_id: p.id,
      // A field rule is listed as an expression for old apps, with its real conditions beside it.
      ...(r.field_condition ? { match_type: 'field', condition: r.field_condition } : { match_type: r.match_type, condition: r.condition }),
      created_at: r.created_at,
      weight: r.weight ?? 0,
    })),
  );
  // The API gives the expression a field rule is judged by, not the row counts of its conversion. Same `rows_before` as `saveRuleAlias`.
  const ruleConversions = payees.flatMap((p) =>
    (p.rename_rules ?? []).flatMap((r) =>
      r.field_condition && r.old_condition
        ? [{ rule_id: r.id, budget_id: budgetId, old_condition: r.old_condition, new_condition: r.field_condition, rows_before: 0 }]
        : [],
    ),
  );

  const subtransactions = storedTransactions.flatMap((t) =>
    (t.subtransactions ?? []).map((s) => ({
      id: s.id,
      budget_id: budgetId,
      transaction_id: t.id,
      amount: s.amount,
      memo: s.memo,
      payee_id: s.payee_id,
      category_id: s.category_id,
      transfer_account_id: s.transfer_account_id,
      transfer_transaction_id: s.transfer_transaction_id,
      deleted: s.deleted,
    })),
  );
  // The local API has no login when auth is off: every request is the local dev
  // user, which is not one of production's members. Adding it keeps the copy
  // readable without touching the owner or the production members.
  const prodMemberIds = new Set(members.map((m) => m.user_id));
  const localMemberIds = (options.extraMemberIds ?? []).filter((id) => !prodMemberIds.has(id));


  const tables: PreparedTable[] = [
    {
      table: 'budgets',
      rows: [{ id: budget.id, name: budget.name, owner_user_id: ownerId, archived_at: budget.archived_at ?? null, revision: budget.revision }],
    },
    {
      table: 'budget_members',
      rows: [...members.map((m) => m.user_id), ...localMemberIds].map((userId) => ({ budget_id: budgetId, user_id: userId })),
    },
    {
      table: 'category_groups',
      rows: groups.map((g) => ({
        id: g.id,
        budget_id: budgetId,
        name: g.name,
        sort_order: g.sort_order,
        is_credit_card_payments: g.is_credit_card_payments,
        hidden: g.hidden,
        internal: g.internal,
        deleted: g.deleted,
      })),
    },
    {
      table: 'category_bundles',
      rows: bundles.map((b) => ({ id: b.id, budget_id: budgetId, group_id: b.group_id, name: b.name })),
    },
    {
      table: 'categories',
      rows: categories.map((c) => ({
        id: c.id,
        budget_id: budgetId,
        group_id: c.group_id,
        name: c.name,
        sort_order: c.sort_order,
        note: c.note,
        hidden: c.hidden,
        internal: c.internal,
        deleted: c.deleted,
        goal_type: c.goal_type,
        goal_needs_whole_amount: c.goal_needs_whole_amount,
        goal_day: c.goal_day,
        goal_cadence: c.goal_cadence,
        goal_cadence_frequency: c.goal_cadence_frequency,
        goal_creation_month: c.goal_creation_month,
        goal_target: c.goal_target,
        goal_target_date: c.goal_target_date,
        goal_snoozed_at: c.goal_snoozed_at,
        user_id: c.user_id,
        bundle_id: c.bundle_id ?? null,
      })),
    },
    {
      table: 'connections',
      rows: budgetConnections.map((c) => ({
        id: c.id,
        user_id: c.linked_by?.user_id ?? ownerId,
        provider: c.provider,
        external_id: c.external_id,
        client_user_id: c.client_user_id,
        status: LOCAL_CONNECTION_STATE.status,
        environment: c.environment,
        institution: c.institution,
        last_synced_at: c.last_synced_at,
        sync_window_days: c.sync_window_days,
        status_message: LOCAL_CONNECTION_STATE.status_message,
        paused_from: null,
        key_source: c.key_source,
        created_at: c.created_at,
        updated_at: c.updated_at,
      })),
    },
    {
      table: 'accounts',
      rows: accounts.map((a) => mapAccountRow(a, budgetId)),
    },
    {
      table: 'payees',
      rows: payees.map((p) => ({
        id: p.id,
        budget_id: budgetId,
        name: p.name,
        transfer_account_id: p.transfer_account_id,
        deleted: p.deleted,
        hidden: p.hidden,
        ...payeeAnswerColumns(p.answer),
      })),
    },
    {
      table: 'payee_renaming_rules',
      rows: renameRules,
    },
    { table: 'rename_rule_conversions', rows: ruleConversions },
    // Before `transactions`: transactions.repeat_rule_id references it.
    {
      table: 'txn_repeat_rules',
      rows: repeatRules.map((r) => ({
        id: r.id,
        budget_id: budgetId,
        account_id: r.account_id,
        payee_id: r.payee_id,
        category_id: r.category_id,
        memo: r.memo,
        amount: r.amount,
        frequency: r.frequency,
        next_due_date: r.next_due_date,
        month_last_day: r.month_last_day,
        deleted: r.deleted,
      })),
    },
    {
      table: 'transactions',
      rows: storedTransactions.map((t) => ({ ...mapTransactionRow(t, budgetId), metadata: statementMetadata(recordOf.get(t.id)) })),
    },
    { table: 'subtransactions', rows: subtransactions },
    { table: 'statement_rows', rows: originals.statement_rows },
    { table: 'transaction_other_parties', rows: originals.transaction_other_parties },
    { table: 'connection_transactions', rows: connectionTransactions },
    { table: 'pluggy_transactions', rows: originals.pluggy_transactions },
    { table: 'pluggy_card_transactions', rows: originals.pluggy_card_transactions },
    { table: 'pluggy_transaction_parties', rows: originals.pluggy_transaction_parties },
    {
      table: 'category_targets',
      rows: targets.map((t) => ({
        id: stableId('target', budgetId, t.category_id),
        budget_id: budgetId,
        category_id: t.category_id,
        kind: t.kind,
        amount_cents: targetAmountCents(t.amount),
        config: json(t.config ?? {}),
        snooze_month: t.snooze_month,
      })),
    },
    {
      table: 'assignments',
      rows: assignments.map((a) => ({
        id: stableId('assignment', budgetId, a.month, a.category_id),
        budget_id: budgetId,
        month: a.month,
        category_id: a.category_id,
        budgeted: a.budgeted,
      })),
    },
    {
      table: 'month_notes',
      rows: monthNotes.map((n) => ({ budget_id: budgetId, month: n.month, note: n.note })),
    },
    {
      table: 'category_notes',
      rows: categoryNotes.map((n) => ({ budget_id: budgetId, category_id: n.category_id, month: n.month, note: n.note })),
    },
  ];

  const pruned = pruneDanglingRefs(users, tables, localMemberIds);
  return { budgetId, budgetRevision: budget.revision, users, tables: pruned.tables, localMemberIds, drops: pruned.drops };
}

function mapAccountRow(a: AccountWire, budgetId: string): Readonly<Record<string, unknown>> {
  return {
    id: a.id,
    budget_id: budgetId,
    name: a.name,
    type: a.type,
    account_group: a.account_group,
    on_budget: a.on_budget,
    closed: a.closed,
    note: a.note,
    cleared_balance: a.cleared_balance,
    uncleared_balance: a.uncleared_balance,
    transfer_payee_id: a.transfer_payee_id,
    direct_import_linked: a.direct_import_linked,
    direct_import_in_error: a.direct_import_in_error,
    connection_id: a.connection_id,
    external_account_id: a.external_account_id,
    institution: a.institution,
    user_id: a.user_id,
    currency: a.currency ?? null,
    last_reconciled_at: a.last_reconciled_at,
    debt_interest_rates: json(a.debt_interest_rates),
    debt_minimum_payments: json(a.debt_minimum_payments),
    debt_escrow_amounts: json(a.debt_escrow_amounts),
    sort_order: a.sort_order,
    deleted: a.deleted,
  };
}

function mapTransactionRow(t: TransactionWire, budgetId: string): Readonly<Record<string, unknown>> {
  return {
    id: t.id,
    budget_id: budgetId,
    account_id: t.account_id,
    date: t.date,
    category_id: t.category_id,
    memo: t.memo,
    cleared: t.cleared,
    approved: t.approved,
    flag_color: t.flag_color,
    flag_name: t.flag_name,
    transfer_account_id: t.transfer_account_id,
    transfer_transaction_id: t.transfer_transaction_id,
    reconciliation_transfer: t.reconciliation_transfer,
    matched_transaction_id: t.matched_transaction_id,
    import_id: t.import_id,
    import_payee_name: t.import_payee_name,
    import_payee_name_original: t.import_payee_name_original,
    debt_transaction_type: t.debt_transaction_type,
    repeat: t.repeat,
    repeat_rule_id: t.repeat_rule_id,
    occurrence_date: t.occurrence_date,
    upcoming: t.upcoming,
    amount: t.amount,
    payee_id: t.payee_id,
    deleted: t.deleted,
  };
}

/**
 * Plan for the replica source. The rows are production's own, already scoped to
 * the budget by the reader and already in insert order, so nothing is remapped
 * here except the two columns the copy owns: the plan is the snapshot plus the
 * local dev user as an extra member, the same courtesy the HTTP plan extends.
 *
 * The HTTP plan also has to blank references that point at rows the API hides
 * (soft-deleted). The replica reads those rows, so a reference is never
 * dangling by omission and `drops` stays empty.
 */
export function buildReplicaPlan(snapshot: ReplicaSnapshot, options: PlanOptions = {}): ImportPlan {
  const members = snapshot.tables.find((t) => t.table === 'budget_members');
  const prodMemberIds = new Set<string>();
  for (const row of members?.rows ?? []) {
    if (typeof row.user_id === 'string') prodMemberIds.add(row.user_id);
  }
  const localMemberIds = (options.extraMemberIds ?? []).filter((id) => prodMemberIds.has(id) === false);
  const extraMembers = localMemberIds.map((user_id) => ({ budget_id: snapshot.budgetId, user_id }));
  return {
    budgetId: snapshot.budgetId,
    budgetRevision: snapshot.budgetRevision,
    users: snapshot.users,
    tables: snapshot.tables.map((t) => {
      const copied = COPIED_BY_TABLE[t.table];
      const rewritten = copied?.rewritten ?? {};
      const rows =
        copied === undefined || Object.keys(rewritten).length === 0
          ? t.rows
          : t.rows.map((row) => ({ ...row, ...rewritten }));
      return { table: t.table, rows: t.table === 'budget_members' ? [...rows, ...extraMembers] : rows };
    }),
    localMemberIds,
    drops: [],
  };
}

/**
 * Point the snapshot's user references at a local user when the local database
 * already has that person: with sign-in on, the dev database holds a
 * `users.id` with production's e-mail, and `users.email` / `users.google_sub`
 * are unique, so production's row cannot be inserted beside it. The production
 * user is dropped and every `userRefs` column is rewritten to the local id;
 * nothing else about the person is touched, and no other row changes.
 */
export function alignUsers(
  snapshot: ReplicaSnapshot,
  localUsers: ReadonlyArray<{ id: string; email: string | null }>,
): { snapshot: ReplicaSnapshot; remapped: ReadonlyArray<{ from: string; to: string; email: string }> } {
  const localIdByEmail = new Map<string, string>();
  for (const user of localUsers) {
    if (user.email !== null) localIdByEmail.set(user.email, user.id);
  }
  const remap = new Map<string, { to: string; email: string }>();
  const users: Array<Readonly<Record<string, unknown>>> = [];
  for (const user of snapshot.users) {
    const id = user.id;
    const email = user.email;
    const local = typeof id === 'string' && typeof email === 'string' ? localIdByEmail.get(email) : undefined;
    if (typeof id !== 'string' || typeof email !== 'string' || local === undefined || local === id) {
      users.push(user);
      continue;
    }
    remap.set(id, { to: local, email });
  }
  if (remap.size === 0) return { snapshot, remapped: [] };
  const tables = snapshot.tables.map((table) => {
    const refs = COPIED_BY_TABLE[table.table]?.userRefs ?? [];
    if (refs.length === 0) return table;
    return {
      table: table.table,
      rows: table.rows.map((row) => {
        const next: Record<string, unknown> = { ...row };
        for (const column of refs) {
          const value = next[column];
          const hit = typeof value === 'string' ? remap.get(value) : undefined;
          if (hit !== undefined) next[column] = hit.to;
        }
        return next;
      }),
    };
  });
  return {
    snapshot: { ...snapshot, users, tables },
    remapped: [...remap].map(([from, hit]) => ({ from, to: hit.to, email: hit.email })),
  };
}