/**
 * Check a local copy of a budget with the app's OWN engine, read only.
 *
 * Loads exactly the rows the screens load (`useBudgetModel`'s queries) from a
 * running API, assembles the `Budget` aggregate and computes one month. Prints
 * Ready to Assign, the envelope total, each account's balance, whether the YNAB
 * invariant holds (Ready to Assign + every envelope = the on-budget accounts'
 * balances) and how many derived upcoming installments the register is served.
 *
 *   cd client && bun scripts/verify-import.ts [--api http://localhost:3100] \
 *     [--budget <id|name>] [--month YYYY-MM]
 */
import {
  accountRowSchema,
  accountsList,
  assignmentRowSchema,
  assignmentsList,
  budgetList,
  budgetListRowSchema,
  bundleRowSchema,
  bundlesList,
  categoriesList,
  categoryRowSchema,
  groupRowSchema,
  groupsList,
  monthNoteRowSchema,
  monthNotesList,
  payeeRowSchema,
  payeesList,
  transactionRowSchema,
  transactionsList,
} from '@shared/contracts/budget';
import type { OperationContract } from '@shared/operation-contract';
import { contractRequest } from '@shared/contract-request';
import type { z } from '@shared/zod';

import { assembleBudget } from '@/budget/data/mapping';
import { computeBudgetMonth } from '@/domain/zeroSum';

const apiUrl = (flagValue('--api') ?? process.env.API_URL ?? 'http://localhost:3100').replace(/\/+$/, '');
/** Set to read a server that requires a session (production); a local dev API is open. */
const token = process.env.BUDGET_API_TOKEN;

function flagValue(flag: string): string | undefined {
  const at = process.argv.indexOf(flag);
  return at >= 0 ? process.argv[at + 1] : undefined;
}

/** One contract call, validated by the contract's own row schema. */
async function get<T>(contract: OperationContract, input: Record<string, unknown>, schema: z.ZodType<T>): Promise<T> {
  const request = contractRequest(contract, input);
  const url = new URL(request.url, apiUrl);
  for (const [key, value] of Object.entries(request.params ?? {})) {
    if (value !== undefined) url.searchParams.set(key, String(value));
  }
  const headers: Record<string, string> = token ? { Authorization: `Bearer ${token}` } : {};
  const response = await fetch(url, { method: request.method, headers });
  if (!response.ok) throw new Error(`${contract.name}: ${response.status} ${await response.text()}`);
  return schema.parse(await response.json());
}

/** Wire rows carry integer milliunits. */
const brlMilli = (milli: number): string => (milli / 1000).toFixed(2);
/** The engine works in integer cents (assembleBudget converts the wire rows). */
const brlCents = (cents: number): string => (cents / 100).toFixed(2);
async function main(): Promise<number> {
  const wanted = flagValue('--budget') ?? '';
  const budgets = await get(budgetList, {}, budgetListRowSchema.array());
  const target = wanted
    ? budgets.find((b) => b.id === wanted || b.name.toLowerCase() === wanted.toLowerCase())
    : budgets[0];
  if (!target) throw new Error(`budget ${wanted || '(first)'} not found; visible: ${budgets.map((b) => b.name).join(', ')}`);

  const scope = { budget_id: target.id };
  const [groups, categories, bundles, accounts, payees, transactions, assignments, monthNotes] = await Promise.all([
    get(groupsList, scope, groupRowSchema.array()),
    get(categoriesList, scope, categoryRowSchema.array()),
    get(bundlesList, scope, bundleRowSchema.array()),
    get(accountsList, scope, accountRowSchema.array()),
    get(payeesList, { ...scope, include_transfers: 'true' }, payeeRowSchema.array()),
    get(transactionsList, scope, transactionRowSchema.array()),
    get(assignmentsList, scope, assignmentRowSchema.array()),
    get(monthNotesList, scope, monthNoteRowSchema.array()),
  ]);

  // `--month` accepts `YYYY-MM` or `YYYYMM`; default is the current month.
  const digits = (flagValue('--month') ?? '').replace(/\D/g, '');
  const now = new Date();
  const month = digits ? Number(digits.slice(0, 4)) * 100 + Number(digits.slice(4, 6)) : now.getUTCFullYear() * 100 + now.getUTCMonth() + 1;

  const budget = assembleBudget({
    budget: target,
    groups,
    categories,
    bundles,
    accounts,
    payees,
    transactions,
    assignments,
    monthNotes,
    currentMonth: month,
  });
  const figures = computeBudgetMonth(budget, month);

  const onBudget = budget.accounts.filter((a) => a.onBudget);
  const accountTotal = onBudget.reduce((sum, a) => sum + a.clearedBalance + a.unclearedBalance, 0);
  const categoriesTotal = Object.values(figures.categories).reduce((sum, c) => sum + c.available, 0);
  const paymentsTotal = Object.values(figures.payments).reduce((sum, p) => sum + p.available, 0);
  const envelopeTotal = figures.readyToAssign + categoriesTotal + paymentsTotal;

  const derived = transactions.filter((t) => t.installment !== undefined);
  const derivedTotal = derived.reduce((sum, t) => sum + t.amount, 0);

  console.log(`api ${apiUrl}`);
  console.log(`budget ${target.name} (${target.id})   month ${month}`);
  console.log(`rows: ${groups.length} groups, ${categories.length} categories, ${accounts.length} accounts, ${payees.length} payees, ${transactions.length} transactions, ${assignments.length} assignments\n`);

  console.log('per-account balance, BRL (as stored on the account row)');
  for (const account of accounts.filter((a) => !a.deleted).sort((a, b) => a.sort_order - b.sort_order)) {
    const flag = account.on_budget ? '' : '  (off budget)';
    console.log(`  ${account.name.padEnd(28)} ${brlMilli(account.cleared_balance + account.uncleared_balance).padStart(12)}${flag}`);
  }

  console.log('\nmonth figures, BRL');
  console.log(`  Ready to Assign                 ${brlCents(figures.readyToAssign).padStart(12)}`);
  console.log(`  categories available            ${brlCents(categoriesTotal).padStart(12)}`);
  console.log(`  card payment envelopes          ${brlCents(paymentsTotal).padStart(12)}`);
  console.log(`  on-budget account balances      ${brlCents(accountTotal).padStart(12)}`);
  console.log(`  derived upcoming installments   ${String(derived.length).padStart(12)} rows, ${brlMilli(derivedTotal)}`);

  const held = categories.filter((c) => !c.deleted && (figures.categories[c.id]?.available ?? 0) !== 0);
  const printed = [...held]
    .sort((a, b) => (figures.categories[b.id]?.available ?? 0) - (figures.categories[a.id]?.available ?? 0))
    .slice(0, 12);
  if (printed.length > 0) {
    console.log('\ncategories with a balance, BRL');
    for (const category of printed) {
      console.log(`  ${category.name.padEnd(40)} ${brlCents(figures.categories[category.id]?.available ?? 0).padStart(12)}`);
    }
  }

  const gap = envelopeTotal - accountTotal;
  console.log(`\ninvariant: Ready to Assign + envelopes ${envelopeTotal === accountTotal ? '=' : '≠'} on-budget balances (${brlCents(envelopeTotal)} vs ${brlCents(accountTotal)}, off by ${brlCents(gap)})`);
  return envelopeTotal === accountTotal ? 0 : 1;
}

try {
  process.exit(await main());
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exit(2);
}
