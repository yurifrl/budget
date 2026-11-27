/**
 * Credit card payment categories (docs/budget-engine-spec.md section 3): the
 * link from a payment category to the card it pays. The amounts live in the
 * zero-sum engine (`computeBudgetMonth().payments`), never here.
 *
 * PURE.
 */

import type { Account, Budget, Category } from "./types";

/** A card, exactly as the engine sees it: an on-budget account in the CREDIT group. */
export const isCardAccount = (a: Pick<Account, "onBudget" | "group">): boolean => a.onBudget && a.group === "CREDIT";

/** Key of the payment envelope of a card that has no payment category (spec P8). */
export const cardEnvelopeKey = (accountId: string): string => `card:${accountId}`;

/** Whether a group id is a credit-card payments group. */
function inPaymentsGroup(budget: Budget, groupId: string): boolean {
  return budget.groups.some((g) => g.id === groupId && g.isCreditCardPayments);
}

/**
 * Whether this category is a card's payment category: it sits in a group the
 * app flagged `isCreditCardPayments`. The API refuses to delete one (409) and
 * the plan hides Delete for it, both from this one flag.
 */
export function isPaymentCategory(budget: Budget, category: Pick<Category, "groupId">): boolean {
  return inPaymentsGroup(budget, category.groupId);
}

/** Ids of the live categories in groups flagged `isCreditCardPayments`. */
function paymentGroupCategoryIds(budget: Budget): Set<string> {
  return new Set(budget.categories.filter((c) => inPaymentsGroup(budget, c.groupId)).map((c) => c.id));
}

/**
 * The one place the card link is resolved (spec P8). One-to-one: each card
 * gets at most one payment-group category, the one named like the card; then,
 * if exactly one card and exactly one payment-group category are left, they
 * pair. Returns payment category id -> card. Payment-group categories absent
 * from the map are ordinary spending categories; cards absent from its values
 * get an envelope under `cardEnvelopeKey`.
 *
 * `categories` overrides `budget.categories` (callers probing a renamed copy).
 */
export function resolveCardLinks(budget: Budget, categories: readonly Category[] = budget.categories): Map<string, Account> {
  const groupIds = paymentGroupCategoryIds(budget);
  const candidates = categories.filter((c) => groupIds.has(c.id));
  const links = new Map<string, Account>();
  const unlinkedCards: Account[] = [];
  for (const card of budget.accounts.filter(isCardAccount)) {
    const match = candidates.find((c) => !links.has(c.id) && c.name === card.name);
    if (match) links.set(match.id, card);
    else unlinkedCards.push(card);
  }
  const unlinked = candidates.filter((c) => !links.has(c.id));
  if (unlinkedCards.length === 1 && unlinked.length === 1) links.set(unlinked[0].id, unlinkedCards[0]);
  return links;
}

/**
 * Every payment envelope of the month: `resolveCardLinks` plus, for data that
 * already holds a deleted payment category (the API now refuses to delete one,
 * but older budgets can), the card that category still pays. Its money stays on
 * the card instead of the deleted-categories row, so no figure moves and the
 * page can still show it under the card's name.
 *
 * The pairing is by name and only into a card with no envelope yet: a live
 * payment category always wins, and two cards never share one envelope.
 */
export function paymentEnvelopes(budget: Budget): Map<string, Account> {
  const links = resolveCardLinks(budget);
  const taken = new Set([...links.values()].map((a) => a.id));
  for (const gone of budget.deletedCategories ?? []) {
    if (links.has(gone.id) || !inPaymentsGroup(budget, gone.groupId)) continue;
    const card = budget.accounts.find((a) => isCardAccount(a) && a.name === gone.name && !taken.has(a.id));
    if (!card) continue;
    links.set(gone.id, card);
    taken.add(card.id);
  }
  return links;
}

/** The card a payment category pays, or undefined (it is then a spending category). */
export function cardAccountForCategory(budget: Budget, category: Category): Account | undefined {
  return resolveCardLinks(
    budget,
    budget.categories.map((c) => (c.id === category.id ? category : c)),
  ).get(category.id);
}
