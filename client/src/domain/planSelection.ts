/**
 * Plan-grid row multi-select (YNAB parity, syscd-app-42c): the checked set
 * and which rows a row-menu action applies to. Pure.
 */
import { isPaymentCategory } from './payments';
import { pickableCategories } from './pickable';
import type { Budget, Category, Cents } from './types';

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
 * YNAB's delete wizard (docs/ynab-plan-parity.md §2, budget-euff): what deleting
 * `ids` has to do, decided from the budget the client already holds. Nothing
 * assigned and no transaction names it → delete at once. Money alone → it goes
 * back to Ready to Assign. A transaction still names it → the person picks a
 * destination and everything (transactions, assigned money, available) moves
 * there, so nothing becomes uncategorized. Ids the client cannot see (a stale
 * row) are deleted plainly and the API has the last word.
 */
export interface CategoryDeletePlan {
  /** Deleted with no dialog: nothing assigned, no transaction names it. */
  plain: string[];
  /** The assigned money returns to Ready to Assign. */
  toRta: string[];
  /** Transactions and assigned money move to the destination the person picks. */
  toDestination: string[];
  /** The dialog to show, or null to delete everything at once. */
  dialog: 'rta' | 'destination' | null;
  /** Assigned money of `toRta` across every month (milliunits; may be negative). */
  rtaMoney: Cents;
  /** Transactions naming a `toDestination` category, each row counted once. */
  transactions: number;
}

export function categoryDeletePlan(budget: Budget, ids: readonly string[]): CategoryDeletePlan {
  const plan: CategoryDeletePlan = {
    plain: [],
    toRta: [],
    toDestination: [],
    dialog: null,
    rtaMoney: 0,
    transactions: 0,
  };
  // A tombstoned category still answers for its rows: the "Move to a category…"
  // action on the Deleted categories row sends them through the same path.
  const known = [...budget.categories, ...(budget.deletedCategories ?? [])];
  const named = new Set<string>();
  for (const t of budget.transactions) {
    if (t.categoryId !== null) named.add(t.categoryId);
    for (const s of t.splits ?? []) if (s.categoryId !== null) named.add(s.categoryId);
  }
  const moving = new Set<string>();
  for (const id of ids) {
    const category = known.find((c) => c.id === id);
    // Money the person assigned to it in any month. Zero rows and zero amounts
    // are both "nothing assigned": the delete moves no money and asks nothing.
    const money = category
      ? Object.values(category.assigned).reduce((sum, assigned) => sum + assigned, 0)
      : 0;
    if (!category) {
      plan.plain.push(id);
    } else if (named.has(id)) {
      plan.toDestination.push(id);
      moving.add(id);
    } else if (money === 0) {
      plan.plain.push(id);
    } else {
      plan.toRta.push(id);
      plan.rtaMoney += money;
    }
  }
  if (plan.toDestination.length > 0) plan.dialog = 'destination';
  else if (plan.toRta.length > 0) plan.dialog = 'rta';
  if (moving.size > 0) {
    plan.transactions = budget.transactions.filter(
      (t) =>
        (t.categoryId !== null && moving.has(t.categoryId)) ||
        (t.splits ?? []).some((s) => s.categoryId !== null && moving.has(s.categoryId)),
    ).length;
  }
  return plan;
}

/**
 * What the delete dialog's destination picker may offer (docs/ynab-plan-parity.md
 * §2c): a live spending category that can take the rows — never one of the
 * categories being deleted, never an archived one, never a card's payment
 * category, never the app's own. The API refuses exactly these as a destination
 * (`categoryAssignability` → 400 `invalid_destination_category`), so the list
 * mirrors the server instead of letting the person pick a dead end. PURE.
 */
export function deleteDestinationChoices(budget: Budget, plan: CategoryDeletePlan): Category[] {
  const going = new Set([...plan.plain, ...plan.toRta, ...plan.toDestination]);
  return pickableCategories(
    budget.categories.filter((c) => !going.has(c.id) && !c.hidden),
    budget.groups,
  );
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
