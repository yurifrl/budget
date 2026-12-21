/**
 * useBudgetModel — the screens' single entry point to budget data.
 *
 * Injects the active `budget_id` from the `budgetUi` slice into every
 * budget-scoped query (screens never thread it) and assembles the results
 * into the engine's `Budget` aggregate via the mapping layer. Derived values
 * (RTA, available, funding state) come from the zero-sum engine, once per
 * viewed month (`useBudgetMonth`).
 */

import { skipToken } from '@reduxjs/toolkit/query';
import { useMemo } from 'react';

import { apiErrorMessage } from '@/platform/api/baseQuery';

import { useAppSelector } from './hooks';
import { t } from './i18n';

import {
  targetsByCategoryFromRows,
  useGetAccountsQuery,
  useGetAssignmentsQuery,
  useGetBudgetsQuery,
  useGetBundlesQuery,
  useGetCategoriesQuery,
  useGetCategoryTargetsQuery,
  useGetGroupsQuery,
  useGetMonthNotesQuery,
  useGetPayeesWithTransfersQuery,
  useGetTransactionsQuery,
} from '@/budget/data/api';
import { assembleBudget } from '@/budget/data/mapping';
import type { Budget } from '@/domain/types';
import { selectActiveBudgetId, selectActiveMonth } from './ui';

export interface BudgetModel {
  /** The active budget id (null until restored/selected). */
  budgetId: string | null;
  /** All budgets, for the switcher. */
  budgets: { id: string; name: string }[] | undefined;
  /** The assembled aggregate; undefined while any source is still loading. */
  budget: Budget | undefined;
  isLoading: boolean;
  error: string | undefined;
}

export function useBudgetModel(): BudgetModel {
  const budgetId = useAppSelector((s) => selectActiveBudgetId(s));
  const currentMonth = useAppSelector((s) => selectActiveMonth(s));

  const scope = budgetId ? { budgetId } : skipToken;
  const budgets = useGetBudgetsQuery();
  const groups = useGetGroupsQuery(scope);
  // `includeDeleted`: a card's payment category may have been deleted before the
  // API refused that; the engine needs the row to keep its money on the card.
  const categories = useGetCategoriesQuery(budgetId ? { budgetId, includeDeleted: true } : skipToken);
  const bundles = useGetBundlesQuery(scope);
  const accounts = useGetAccountsQuery(scope);
  const payees = useGetPayeesWithTransfersQuery(scope);
  const transactions = useGetTransactionsQuery(scope);
  const assignments = useGetAssignmentsQuery(scope);
  const monthNotes = useGetMonthNotesQuery(scope);
  const categoryTargets = useGetCategoryTargetsQuery(scope);

  const budgetRow = budgets.data?.find((b) => b.id === budgetId);

  const budget: Budget | undefined = useMemo(() => {
    if (
      !budgetRow ||
      !groups.data ||
      !categories.data ||
      !bundles.data ||
      !accounts.data ||
      !payees.data ||
      !transactions.data ||
      !assignments.data ||
      !monthNotes.data ||
      !categoryTargets.data
    ) {
      return undefined;
    }
    const assembled = assembleBudget({
      budget: budgetRow,
      groups: groups.data,
      categories: categories.data,
      bundles: bundles.data,
      accounts: accounts.data,
      payees: payees.data,
      transactions: transactions.data,
      assignments: assignments.data,
      monthNotes: monthNotes.data,
      currentMonth,
    });
    // One source of truth for targets: a `category_targets` row wins over the
    // legacy YNAB goal_* mapping; either way `category.target` is the unified
    // `CategoryTarget` every consumer (engine, ball, editor, auto-assign) reads.
    const targets = targetsByCategoryFromRows(categoryTargets.data);
    // The raw wire row carries the stored reconciliation flag; decoration lives
    // here because the mapping layer is shared and maps only what the engine needs.
    const reconciliationIds = new Set(
      transactions.data.filter((row) => row.reconciliation_transfer === true).map((row) => row.id),
    );
    return {
      ...assembled,
      transactions:
        reconciliationIds.size > 0
          ? assembled.transactions.map((txn) =>
              reconciliationIds.has(txn.id) ? { ...txn, reconciliationTransfer: true } : txn,
            )
          : assembled.transactions,
      categories: assembled.categories.map((c) => {
        const t = targets.get(c.id);
        return t ? { ...c, target: t } : c;
      }),
    };
  }, [
    budgetRow,
    groups.data,
    categories.data,
    bundles.data,
    accounts.data,
    payees.data,
    transactions.data,
    assignments.data,
    monthNotes.data,
    categoryTargets.data,
    currentMonth,
  ]);

  const sources = [budgets, groups, categories, bundles, accounts, payees, transactions, assignments, monthNotes, categoryTargets];
  const isLoading = sources.some((q) => q.isLoading);
  const firstError = sources.find((q) => q.error);
  const error = firstError
    ? apiErrorMessage(firstError.error, t('budget.loadFailed'))
    : undefined;

  return { budgetId, budgets: budgets.data, budget, isLoading, error };
}
