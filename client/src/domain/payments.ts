/**
 * Credit card payment categories (docs/budget-engine-spec.md section 3): the
 * link from a payment category to the card it pays. The amounts live in the
 * zero-sum engine (`computeBudgetMonth().payments`), never here.
 *
 * PURE.
 */

import type { Account, Budget, Category } from "./types";

/**
 * A card, exactly as the engine sees it: an on-budget account in the CREDIT group. Closing moves an account to the CLOSED group,
 * where its type says what it was: a closed card stays a card, or closing it would change the plan of every past month.
 */
export const isCardAccount = (a: Pick<Account, "onBudget" | "group" | "type">): boolean =>
  a.onBudget && (a.group === "CREDIT" || (a.group === "CLOSED" && a.type === "credit"));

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

/**
 * The one place the card link is resolved (spec P8). One-to-one: each card
 * gets at most one payment-group category, the one named like the card; then,
 * if exactly one card and exactly one payment-group category are left, they
 * pair. Open cards go first in both steps: a closed one may have the name of a
 * new one, and must not take its category. Returns payment category id -> card. Payment-group categories absent
 * from the map are ordinary spending categories; cards absent from its values
 * get an envelope under `cardEnvelopeKey`.
 *
 * `categories` overrides `budget.categories` (callers probing a renamed copy,
 * or adding the payment categories a delete left behind).
 */
export function resolveCardLinks(budget: Budget, categories: readonly Category[] = budget.categories): Map<string, Account> {
  const candidates = categories.filter((c) => inPaymentsGroup(budget, c.groupId));
  const links = new Map<string, Account>();
  const unlinkedCards: Account[] = [];
  const cards = budget.accounts.filter(isCardAccount);
  const isOpen = (card: Account) => card.group !== "CLOSED";
  for (const card of [...cards.filter(isOpen), ...cards.filter((c) => !isOpen(c))]) {
    const match = candidates.find((c) => !links.has(c.id) && c.name === card.name);
    if (match) links.set(match.id, card);
    else unlinkedCards.push(card);
  }
  const unlinked = candidates.filter((c) => !links.has(c.id));
  const open = unlinkedCards.filter(isOpen);
  const left = open.length > 0 ? open : unlinkedCards;
  if (left.length === 1 && unlinked.length === 1) links.set(unlinked[0].id, left[0]);
  return links;
}

/**
 * Every payment envelope of the month: `resolveCardLinks` over the live payment
 * categories and, for data that already holds a deleted one (the API now
 * refuses to delete one, but older budgets can), over those too — so the card
 * keeps that money instead of it landing on the deleted-categories row, and the
 * page can still show the envelope under the card's name. One algorithm, so a
 * deleted category pairs exactly like a live one (name, then one-to-one).
 */
export function paymentEnvelopes(budget: Budget): Map<string, Account> {
  const gone = (budget.deletedCategories ?? []).filter((c) => inPaymentsGroup(budget, c.groupId));
  if (gone.length === 0) return resolveCardLinks(budget);
  return resolveCardLinks(budget, [...budget.categories, ...gone]);
}

/** The card a payment category pays, or undefined (it is then a spending category). */
export function cardAccountForCategory(budget: Budget, category: Category): Account | undefined {
  return resolveCardLinks(
    budget,
    budget.categories.map((c) => (c.id === category.id ? category : c)),
  ).get(category.id);
}
