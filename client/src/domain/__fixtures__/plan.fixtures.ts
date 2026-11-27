/** Hand-built categories and engine months for the plan*.test.ts files (test support only). */
import type { Budget, Category, CategoryGroup, MonthKey } from '../types';
import {
  NO_BREAKDOWN,
  type BudgetMonth,
  type CategoryMonth,
  type PaymentMonth,
  type UncategorizedBreakdown,
} from '../zeroSum';

export const JUN: MonthKey = 202606;

export const cat = (id: string, groupId = 'g1', extra: Partial<Category> = {}): Category => ({
  id,
  groupId,
  name: id.toUpperCase(),
  assigned: {},
  activity: {},
  ...extra,
});

export const group = (id: string, name = id): CategoryGroup => ({ id, name, categoryIds: [] });

/** A blank row (nothing assigned, nothing moved, nothing available). */
export const zeroRow = (f: Partial<CategoryMonth> = {}): CategoryMonth => ({
  assigned: 0,
  activity: 0,
  carryover: 0,
  available: 0,
  cashOverspend: 0,
  creditOverspend: 0,
  ...f,
});

/** A blank payment envelope (card payment row), zeros by default. */
export const paymentRow = (accountId: string, f: Partial<PaymentMonth> = {}): PaymentMonth => ({
  accountId,
  assigned: 0,
  funded: 0,
  fromUncategorized: 0,
  payments: 0,
  available: 0,
  debt: 0,
  underfunded: 0,
  ...f,
});

/** An engine month holding only the given spending-category figures. */
export const month = (
  categories: Record<string, Partial<CategoryMonth>> = {},
  m: MonthKey = JUN,
  extras: {
    uncategorized?: Partial<CategoryMonth>;
    orphaned?: Partial<CategoryMonth>;
    /** The uncategorized row's legs (budget-vzyx): money without a count would be a fixture bug. */
    breakdown?: Partial<UncategorizedBreakdown>;
  } = {},
): BudgetMonth =>
  ({
    month: m,
    readyToAssign: 0,
    categories: Object.fromEntries(
      Object.entries(categories).map(([id, f]) => [id, zeroRow(f)]),
    ),
    payments: {},
    uncategorized: zeroRow(extras.uncategorized),
    orphaned: zeroRow(extras.orphaned),
    uncategorizedBreakdown: { ...NO_BREAKDOWN, ...extras.breakdown },
  }) as BudgetMonth;

export const budgetOf = (parts: Pick<Budget, 'groups' | 'categories'> & Partial<Budget>): Budget =>
  ({ bundles: [], accounts: [], transactions: [], payees: [], ...parts }) as Budget;
