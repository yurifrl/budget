/**
 * Production read side of the importer: one authenticated HTTP GET per
 * operation, through the same `createApiClient` the CLI and MCP use. Reads
 * production, never writes it. The only credential it touches is the stored
 * CLI credential (`~/.config/budget/credentials.json`, via `getAccessToken`);
 * it never opens a database connection and never reads 1Password.
 */
import { createApiClient, type ApiClient } from '../../src/core/client';
import { getAccessToken } from '../../src/cli/auth';
import { normalizeApiUrl, resolveConfigDir } from '../../src/cli/credentials';
import type { OperationContract, OperationOutput } from '@shared/operation-contract';

import {
  accountsList,
  assignmentsList,
  budgetList,
  budgetRevisionGet,
  bundlesList,
  categoriesList,
  categoryNotesList,
  categoryTargetsList,
  groupsList,
  membersList,
  monthNotesList,
  payeesList,
  repeatRulesList,
  transactionsGet,
  transactionsList,
} from '@shared/contracts/budget';
import { connectionsList } from '@shared/contracts/connections';
import { monthKey, monthToDate } from './map';

/** The element type of an operation whose output is `z.array(...)`. */
export type RowOf<C extends OperationContract> = OperationOutput<C> extends readonly (infer E)[] ? E : never;

export type BudgetWire = RowOf<typeof budgetList>;
export type MemberWire = OperationOutput<typeof membersList>['members'][number];
export type ConnectionWire = RowOf<typeof connectionsList>;
export type TransactionWire = RowOf<typeof transactionsList>;
export type AccountWire = RowOf<typeof accountsList>;
export type CategoryWire = RowOf<typeof categoriesList>;

export type BudgetWithRevision = BudgetWire & { revision: number };

/** A category note row carries its month: the wire list only returns `{category_id, note}` per month. */
export type CategoryNoteWire = RowOf<typeof categoryNotesList> & { month: string };

/** What is stored of the original of one imported row, as `budget_transactions_get` serves it; `import` is null for a file's. */
export type ImportWire = Pick<OperationOutput<typeof transactionsGet>, 'import' | 'bank_record'> & {
  transaction_id: string;
  /** The bank's object: only an API from before `bank_record` sends it. */
  raw: unknown;
};

export interface ProdSnapshot {
  budget: BudgetWithRevision;
  members: MemberWire[];
  groups: RowOf<typeof groupsList>[];
  bundles: RowOf<typeof bundlesList>[];
  categories: CategoryWire[];
  targets: RowOf<typeof categoryTargetsList>[];
  accounts: AccountWire[];
  payees: RowOf<typeof payeesList>[];
  transactions: TransactionWire[];
  assignments: RowOf<typeof assignmentsList>[];
  repeatRules: RowOf<typeof repeatRulesList>[];
  monthNotes: RowOf<typeof monthNotesList>[];
  categoryNotes: CategoryNoteWire[];
  connections: ConnectionWire[];
  /**
   * What is stored of the original of every imported row (`connection_transactions`,
   * the provider's tables, `statement_rows`). Only reachable one transaction at a
   * time, and the input of the register's derived upcoming installments.
   */
  imports: ImportWire[];
}

/** Local dev API default, matching api/src/cli.ts. */
export const DEFAULT_API_URL = 'http://localhost:3100';

/**
 * The months that have any category note, derived from the data that can hold
 * or justify one (assignments, month notes, transaction dates, repeat-rule due
 * dates). `budget_category_notes_list` is month-scoped, so this is the exact
 * set the snapshot can see; a category note is always held against a month
 * that also has data in this set.
 */
export function categoryNoteMonths(s: Pick<ProdSnapshot, 'assignments' | 'monthNotes' | 'transactions' | 'repeatRules'>): string[] {
  const months = new Set<number>();
  for (const a of s.assignments) months.add(monthKey(a.month));
  for (const n of s.monthNotes) months.add(monthKey(n.month));
  for (const t of s.transactions) months.add(monthKey(t.date));
  for (const r of s.repeatRules) months.add(monthKey(r.next_due_date));
  return [...months].sort((a, b) => a - b).map(monthToDate);
}

/** Detail reads in flight at once. */
const IMPORT_CONCURRENCY = 8;

/**
 * What is stored of the original of each imported row of the budget.
 * `budget_transactions_get` is the only read that serves it and it takes one
 * id, so this costs one request per imported row.
 */
async function fetchImports(client: ApiClient, budgetId: string, transactions: TransactionWire[]): Promise<ImportWire[]> {
  const pending = transactions.filter((t) => t.import_id !== null).map((t) => t.id);
  const imports: ImportWire[] = [];
  let cursor = 0;
  const worker = async (): Promise<void> => {
    while (cursor < pending.length) {
      const id = pending[cursor++];
      const detail = await client.call<OperationOutput<typeof transactionsGet> & { import: { raw?: unknown } | null }>(transactionsGet, {
        id,
        budget_id: budgetId,
      });
      imports.push({ import: detail.import, bank_record: detail.bank_record, transaction_id: id, raw: detail.import?.raw ?? null });
    }
  };
  await Promise.all(Array.from({ length: Math.min(IMPORT_CONCURRENCY, pending.length) }, worker));
  return imports;
}

export async function fetchSnapshot(client: ApiClient, budgetId: string): Promise<ProdSnapshot> {
  const [allBudgets, revision, members, groups, bundles, categories, targets, accounts, payees, transactions, assignments, repeatRules, monthNotes, connections] =
    await Promise.all([
      client.call<BudgetWire[]>(budgetList, {}),
      client.call<OperationOutput<typeof budgetRevisionGet>>(budgetRevisionGet, { budget_id: budgetId }),
      client.call<OperationOutput<typeof membersList>>(membersList, { budget_id: budgetId }),
      client.call<RowOf<typeof groupsList>[]>(groupsList, { budget_id: budgetId }),
      client.call<RowOf<typeof bundlesList>[]>(bundlesList, { budget_id: budgetId }),
      client.call<CategoryWire[]>(categoriesList, { budget_id: budgetId }),
      client.call<RowOf<typeof categoryTargetsList>[]>(categoryTargetsList, { budget_id: budgetId }),
      client.call<AccountWire[]>(accountsList, { budget_id: budgetId }),
      client.call<RowOf<typeof payeesList>[]>(payeesList, { budget_id: budgetId, include_transfers: 'true' }),
      client.call<TransactionWire[]>(transactionsList, { budget_id: budgetId }),
      client.call<RowOf<typeof assignmentsList>[]>(assignmentsList, { budget_id: budgetId }),
      client.call<RowOf<typeof repeatRulesList>[]>(repeatRulesList, { budget_id: budgetId }),
      client.call<RowOf<typeof monthNotesList>[]>(monthNotesList, { budget_id: budgetId }),
      client.call<ConnectionWire[]>(connectionsList, {}),
    ]);

  const budget = allBudgets.find((b) => b.id === budgetId);
  if (!budget) {
    throw new Error(`budget ${budgetId} is not visible to this credential (expected this user's budget)`);
  }

  const months = categoryNoteMonths({ assignments, monthNotes, transactions, repeatRules });
  const noteRows = await Promise.all(
    months.map(async (month) => {
      const rows = await client.call<RowOf<typeof categoryNotesList>[]>(categoryNotesList, { budget_id: budgetId, month });
      return rows.map((r) => ({ ...r, month }));
    }),
  );

  return {
    budget: { ...budget, revision: revision.revision },
    members: members.members,
    groups,
    bundles,
    categories,
    targets,
    accounts,
    payees,
    transactions,
    assignments,
    repeatRules,
    monthNotes,
    categoryNotes: noteRows.flat(),
    connections,
    imports: await fetchImports(client, budgetId, transactions),
  };
}

/** One authenticated client against `apiUrl` using the stored CLI credential. */
export async function connectSource(apiUrl: string, configDir: string): Promise<ApiClient> {
  const base = normalizeApiUrl(apiUrl);
  const token = await getAccessToken({ apiUrl: base, configDir });
  return createApiClient({ baseUrl: base, token });
}

export function sourceConfig(env: NodeJS.ProcessEnv): { apiUrl: string; configDir: string } {
  return {
    apiUrl: env.BUDGET_API_URL || env.API_URL || DEFAULT_API_URL,
    configDir: resolveConfigDir(env),
  };
}