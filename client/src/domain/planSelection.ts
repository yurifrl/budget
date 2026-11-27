/**
 * Plan-grid row multi-select (YNAB parity, syscd-app-42c): the checked set
 * and which rows a row-menu action applies to. Pure.
 */
import { isPaymentCategory } from './payments';
import type { Budget, Category } from './types';
import { categoryFigures, type BudgetMonth } from './zeroSum';

/** Check / uncheck one row; returns a new set (the input is not mutated). */
export function toggleChecked(checked: ReadonlySet<string>, id: string): Set<string> {
  const next = new Set(checked);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  return next;
}

/** A menu opened on `id` acts on the whole selection: 2+ rows checked and `id` is one of them. */
export function isBatchTarget(checked: ReadonlySet<string>, id: string): boolean {
  return checked.size > 1 && checked.has(id);
}

/** Rows a menu action on `id` applies to: the whole selection (in check order) or just `id`. */
export function menuTargetIds(checked: ReadonlySet<string>, id: string): string[] {
  return isBatchTarget(checked, id) ? [...checked] : [id];
}

/**
 * xvu scope B: activity-bearing categories ask confirmation before delete
 * (YNAB parity). True when any of `ids` is a known category with non-zero
 * activity in the engine's month; unknown ids never ask.
 */
export function deleteNeedsConfirm(
  ids: readonly string[],
  categories: readonly Pick<Category, 'id'>[],
  bm: BudgetMonth,
): boolean {
  return ids.some((cid) => {
    const c = categories.find((x) => x.id === cid);
    return c ? categoryFigures(bm, c.id).activity !== 0 : false;
  });
}

/**
 * N5: a card's payment category is hidden, never deleted — that row carries the
 * card's money, so deleting it would strand the money on a deleted-category
 * row. Delete is offered only for a set of categories with no payment category
 * in it, and never for the credit-card payments group. The API refuses the same
 * two cases (409), so this rule only keeps the menu from offering a dead end.
 */
export function canDeleteCategories(budget: Budget, ids: readonly string[]): boolean {
  return ids.every((id) => {
    const cat = budget.categories.find((c) => c.id === id);
    return cat ? !isPaymentCategory(budget, cat) : true;
  });
}

/** Same rule for a group: the credit-card payments group is hidden, never deleted. */
export function canDeleteGroup(budget: Budget, groupId: string): boolean {
  return budget.groups.find((g) => g.id === groupId)?.isCreditCardPayments !== true;
}
