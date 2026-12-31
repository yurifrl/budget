/**
 * Credit card payment categories — YNAB "Credit Card Payments" group
 * (docs/budget-engine-spec.md section 3).
 *
 * A payment category's Available is a carried envelope (P1), never derived from
 * the card balance; the balance only drives `debt` and `underfunded` (P4).
 * These tests pin the arithmetic of the old payment tests under the spec: the
 * debt numbers survive, the Available numbers do not.
 */

import { describe, expect, it } from "bun:test";
import { cardAccountForCategory, isCardAccount, paymentEnvelopes } from "./payments";
import type { Budget, MonthKey } from "./types";
import { computeBudgetMonth } from "./zeroSum";
import { dateIn, payId, scenario, type Scenario } from "./__fixtures__/zeroSum.fixtures";

const JUN: MonthKey = 202606;
const PAY = payId("Card");

/** One checking account with plenty of cash and one card; opening rows before June. */
const base = (): Scenario =>
  scenario({ cash: ["Checking"], cards: ["Card"], categories: ["Mercado"] }).startingBalance(
    "Checking",
    20_000_000,
    dateIn(202605, 1),
  );

const pay = (b: Budget, month: MonthKey = JUN) => computeBudgetMonth(b, month).payments[PAY];

describe("payment category figures (P1, P3, P4)", () => {
  it("a card with debt and nothing assigned has Available 0 and is fully underfunded", () => {
    const b = base().startingBalance("Card", -445369, dateIn(202605, 1)).build();
    expect(pay(b)).toMatchObject({ assigned: 0, available: 0, debt: 445369, underfunded: 445369 });
  });

  it("a card holding credit (positive balance) has no debt and no Available", () => {
    const b = base().startingBalance("Card", 5000, dateIn(202605, 1)).build();
    expect(pay(b)).toMatchObject({ available: 0, debt: 0, underfunded: 0 });
  });

  it("a zero balance means nothing to pay", () => {
    const b = base().build();
    expect(pay(b)).toMatchObject({ available: 0, debt: 0, underfunded: 0 });
  });

  it("debt sums every non-upcoming row on the card, cleared or not", () => {
    const b = base()
      .startingBalance("Card", -445369, dateIn(202605, 1))
      .add({ accountId: "Card", date: dateIn(JUN, 3), outflow: 55000, cleared: "uncleared" })
      .build();
    expect(pay(b)).toMatchObject({ debt: 500369, available: 0, underfunded: 500369 });
  });

  it("moving money out of a payment category is a negative assignment: Available goes negative, no balance term", () => {
    const b = base().startingBalance("Card", -8759990, dateIn(202605, 1)).assign(PAY, JUN, -8759990).build();
    expect(pay(b)).toMatchObject({ assigned: -8759990, available: -8759990, debt: 8759990 });
    const deeper = base().startingBalance("Card", -8759990, dateIn(202605, 1)).assign(PAY, JUN, -12000000).build();
    expect(pay(deeper).available).toBe(-12000000);
  });

  it("moving money in funds the payment one-for-one and leaves the rest underfunded", () => {
    const b = base().startingBalance("Card", -8759990, dateIn(202605, 1)).assign(PAY, JUN, 500000).build();
    expect(pay(b)).toMatchObject({ assigned: 500000, available: 500000, debt: 8759990, underfunded: 8259990 });
  });

  it("the month's assignment adds to Available and shrinks underfunded", () => {
    const b = base().startingBalance("Card", -445369, dateIn(202605, 1)).assign(PAY, JUN, 150000).build();
    expect(pay(b)).toMatchObject({ assigned: 150000, available: 150000, debt: 445369, underfunded: 295369 });
  });
});

describe("cardAccountForCategory", () => {
  it("matches the card by name", () => {
    const b = scenario({ cash: ["Checking"], cards: ["Visa", "Master"] }).build();
    const category = b.categories.find((c) => c.id === payId("Master"))!;
    expect(cardAccountForCategory(b, category)?.id).toBe("Master");
  });

  it("falls back to the only card when the category name drifted", () => {
    const b = scenario({ cash: ["Checking"], cards: ["Visa"] }).build();
    const category = { ...b.categories.find((c) => c.id === payId("Visa"))!, name: "Renamed" };
    expect(cardAccountForCategory(b, category)?.id).toBe("Visa");
  });

  it("does not guess between several cards (P8: pairs only when one card and one category are left)", () => {
    const b = scenario({ cash: ["Checking"], cards: ["Visa", "Master"] }).build();
    for (const c of b.categories) c.name = `Renamed ${c.id}`;
    const category = b.categories.find((c) => c.id === payId("Visa"))!;
    expect(cardAccountForCategory(b, category)).toBeUndefined();
  });

  it("a card is an on-budget CREDIT-group account, as the engine sees it", () => {
    const b = scenario({ cash: ["Checking"], cards: ["Visa"], offBudget: ["Tracked"] }).build();
    const [checking, visa, tracked] = b.accounts;
    expect(isCardAccount(checking)).toBe(false);
    expect(isCardAccount(visa)).toBe(true);
    expect(isCardAccount(tracked)).toBe(false);
    // type "credit" alone does not make a card: the CREDIT group and on-budget do.
    expect(isCardAccount({ ...visa, group: "CASH" })).toBe(false);
    expect(isCardAccount({ ...visa, onBudget: false })).toBe(false);
    // ...and a credit-group account of another type does (a line of credit).
    const lineOfCredit = { ...visa, type: "checking" as const };
    expect(isCardAccount(lineOfCredit)).toBe(true);
  });

  it("a closed card is a card still, and a closed cash account is not (budget-yqdk)", () => {
    const [checking, visa] = scenario({ cash: ["Checking"], cards: ["Visa"] }).build().accounts;
    expect(isCardAccount({ ...visa, group: "CLOSED" })).toBe(true);
    expect(isCardAccount({ ...visa, group: "CLOSED", onBudget: false })).toBe(false);
    expect(isCardAccount({ ...checking, group: "CLOSED" })).toBe(false);
  });

  it("a closed card never takes the category of an open one (budget-yqdk)", () => {
    const b = scenario({ cash: ["Checking"], cards: ["Old", "New"] }).build();
    const [, old, now] = b.accounts;
    old.group = "CLOSED";
    const category = b.categories.find((c) => c.id === payId("New"))!;
    // The new card has the name of the old one, which had its category deleted.
    old.name = "New";
    b.categories = [category];
    expect(cardAccountForCategory(b, category)?.id).toBe(now.id);
    // Neither has the category's name: the open one is the only one left.
    category.name = "Renamed";
    expect(cardAccountForCategory(b, category)?.id).toBe(now.id);
    // Without an open card without category, the closed one keeps it.
    b.accounts = b.accounts.filter((a) => a !== now);
    expect(cardAccountForCategory(b, category)?.id).toBe(old.id);
  });
});

// ---------------------------------------------------------------------------
// budget-xxpr review: the uncategorized rollover charges a card by the debt its
// payment envelope does not cover, summed over the envelopes mapped to that
// card. That sum is a single term only while a card has exactly ONE envelope,
// so the one-to-one link is pinned here on the shapes that could break it.
// ---------------------------------------------------------------------------

describe("one payment envelope per card (P8)", () => {
  /** The card each envelope key pays, per card id — the map the engine consumes. */
  const perCard = (b: Budget): Record<string, string[]> => {
    const keys: Record<string, string[]> = {};
    for (const [key, card] of paymentEnvelopes(b)) keys[card.id] = [...(keys[card.id] ?? []), key];
    return keys;
  };

  /** Every card, the envelope keys it owns, and the rows the month gave it. */
  const enginePerCard = (b: Budget) => {
    const month = computeBudgetMonth(b, 202606);
    const keys = perCard(b);
    return b.accounts
      .filter(isCardAccount)
      .map((card) => ({
        card: card.id,
        envelopes: keys[card.id] ?? [],
        rows: Object.entries(month.payments)
          .filter(([, p]) => p.accountId === card.id)
          .map(([key]) => key),
      }));
  };

  const twoCards = (): Scenario =>
    scenario({ cash: ["Checking"], cards: ["Visa", "Master"], categories: ["Mercado"] });

  it("a second category carrying the card's own name is not a second envelope", () => {
    // An import can leave a duplicate payment-group category with the same name;
    // the card pairs by name once, and the leftover category pairs with nothing.
    const b = scenario({ cash: ["Checking"], cards: ["Card"], categories: ["Mercado"] }).build();
    const live = b.categories.find((c) => c.id === payId("Card"))!;
    b.categories.push({ ...live, id: "pay-dup" });
    expect(perCard(b)).toEqual({ Card: [payId("Card")] });
  });

  it("a deleted payment category beside a live duplicate keeps one envelope each", () => {
    const b = scenario({ cash: ["Checking"], cards: ["Card"], categories: ["Mercado"] }).build();
    const live = b.categories.find((c) => c.id === payId("Card"))!;
    b.deletedCategories = [{ ...live, id: "pay-gone" }];
    expect(perCard(b)).toEqual({ Card: [payId("Card")] });
  });

  it("a drifted name still gives its card one envelope, not a second one", () => {
    const b = scenario({ cash: ["Checking"], cards: ["Visa"], categories: ["Mercado"] }).build();
    for (const c of b.categories) c.name = `Renamed ${c.id}`;
    expect(perCard(b)).toEqual({ Visa: [payId("Visa")] });
  });

  it("a deleted payment category still pays its own card — one envelope per card", () => {
    const b = twoCards().build();
    const gone = b.categories.find((c) => c.id === payId("Master"))!;
    b.categories = b.categories.filter((c) => c.id !== gone.id);
    b.deletedCategories = [gone];
    expect(enginePerCard(b)).toEqual([
      { card: "Visa", envelopes: [payId("Visa")], rows: [payId("Visa")] },
      { card: "Master", envelopes: [payId("Master")], rows: [payId("Master")] },
    ]);
  });

  it("every card has exactly one envelope row in the month, so the uncovered sum has one term per card", () => {
    for (const b of [scenario({ cash: ["Checking"], cards: ["Card"], categories: ["Mercado"] }).build(), twoCards().build()]) {
      for (const card of enginePerCard(b)) {
        expect(card.envelopes).toHaveLength(1);
        expect(card.rows).toEqual(card.envelopes);
      }
    }
  });
});
