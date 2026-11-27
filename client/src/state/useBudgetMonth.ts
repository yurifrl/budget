/**
 * useBudgetMonth — the zero-sum engine's figures for the viewed month, computed
 * once per (budget, month) (domain `budgetMonth` cache) and handed to every row.
 * Screens never call the engine per row. Before the budget loads this returns
 * an all-zero month so callers need no null branches.
 */

import { useMemo } from 'react';

import {
  budgetMonth,
  NO_BREAKDOWN,
  type BudgetMonth,
  type CategoryMonth,
} from '@/domain/zeroSum';
import type { Budget, MonthKey } from '@/domain/types';

const zero: CategoryMonth = { assigned: 0, activity: 0, carryover: 0, available: 0, cashOverspend: 0, creditOverspend: 0 };
const emptyMonth = (month: MonthKey): BudgetMonth => ({
  month,
  readyToAssign: 0,
  categories: {},
  payments: {},
  uncategorized: zero,
  orphaned: zero,
  uncategorizedBreakdown: NO_BREAKDOWN,
});

export function useBudgetMonth(budget: Budget | undefined, month: MonthKey): BudgetMonth {
  return useMemo(() => (budget ? budgetMonth(budget, month) : emptyMonth(month)), [budget, month]);
}
