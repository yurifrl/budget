/**
 * The Plan's automatic "Uncategorized Transactions" row (YNAB parity §3,
 * budget-vzyx): how many transactions it covers, what its money is made of, the
 * colour of its AVAILABLE pill and which consequence sentence the month earned.
 * Pure — every number is the engine's, so the count can never drift from the
 * amount, and the sentence can never claim a policy the engine did not run.
 *
 * budget-xxpr: every uncategorized part that ends the month as card debt leaves
 * next month's Ready to Assign too, so a part's own `swept` (never its spend) is
 * what the sentence is judged from.
 */
import { describe, expect, test } from 'bun:test';

import { ACCOUNT_ALL, ACCOUNT_NONE } from './accountFilter';
import { JUN, month } from './__fixtures__/plan.fixtures';
import { uncategorizedConsequence, uncategorizedFacts, type UncategorizedFacts } from './uncategorized';
import type { BudgetMonth, UncategorizedPart } from './zeroSum';

/** Card parts: 130 spent, all of it still owed at the month's end. */
const CARD = { accountId: 'Card', spend: 100_00, count: 1, swept: 100_00 };
const VISA = { accountId: 'Visa', spend: 30_00, count: 1, swept: 30_00 };
/** The same cards, paid off inside the month: nothing leaves next month. */
const CARD_PAID = { accountId: 'Card', spend: 100_00, count: 1, swept: 0 };
const VISA_PAID = { accountId: 'Visa', spend: 30_00, count: 1, swept: 0 };

/**
 * The row's facts for a month holding `cash` + `card` of uncategorized spending
 * over `count` transactions, with `sweep` taken off next month's Ready to
 * Assign. The row's Activity and Available are minus that spending — exactly
 * what the engine hands over.
 */
function factsFor(
  cash: number,
  card: number,
  sweep: number,
  { count = 2, cards = [] as UncategorizedPart[] } = {},
): UncategorizedFacts {
  const spent = cash + card;
  const bm = month({}, JUN, {
    uncategorized: {
      activity: -spent,
      available: -spent,
      cashOverspend: cash,
      creditOverspend: card,
    },
    breakdown: { count, cash, credit: card, cards, sweep },
  });
  const facts = uncategorizedFacts(bm);
  if (!facts) throw new Error(`the month holds ${spent} cents, so the row exists`);
  return facts;
}

describe('uncategorizedFacts', () => {
  test('a month with no uncategorized transaction has no row', () => {
    expect(uncategorizedFacts(month({}, JUN))).toBeNull();
  });

  test('cash spending: the count from the legs, the cash side, a red pill', () => {
    // Money that leaves the plan next month is a cash overspend: red, as on any
    // category row (the grid's own precedence: cash wins over card).
    expect(factsFor(50_00, 0, 50_00)).toEqual({
      count: 2,
      activity: -50_00,
      available: -50_00,
      cash: 50_00,
      card: 0,
      cards: [],
      sweep: 50_00,
      consequence: 'swept',
      cardPart: null,
      pill: 'red',
    });
  });

  test('card spending still owed: a credit pill, and the money leaves next month', () => {
    // budget-xxpr: the card side that ends the month as debt is deducted from
    // next month's Ready to Assign and set aside in the card's payment.
    expect(factsFor(0, 130_00, 130_00, { cards: [CARD, VISA] })).toEqual({
      count: 2,
      activity: -130_00,
      available: -130_00,
      cash: 0,
      card: 130_00,
      cards: [CARD, VISA],
      sweep: 130_00,
      consequence: 'swept',
      cardPart: null,
      pill: 'credit',
    });
  });

  test('card spending the card already covered: nothing leaves next month', () => {
    // Paid off inside the month, or a card carrying credit: there is no debt to
    // charge, so the row must not claim money leaves Ready to Assign.
    expect(factsFor(0, 130_00, 0, { cards: [CARD_PAID, VISA_PAID] })).toEqual({
      count: 2,
      activity: -130_00,
      available: -130_00,
      cash: 0,
      card: 130_00,
      cards: [CARD_PAID, VISA_PAID],
      sweep: 0,
      consequence: 'owedNothing',
      cardPart: null,
      pill: 'credit',
    });
  });

  test('cash and cards owed in one month: red, both swept, the card line on top', () => {
    expect(factsFor(50_00, 130_00, 180_00, { count: 3, cards: [CARD, VISA] })).toEqual({
      count: 3,
      activity: -180_00,
      available: -180_00,
      cash: 50_00,
      card: 130_00,
      cards: [CARD, VISA],
      sweep: 180_00,
      consequence: 'swept',
      cardPart: 'swept',
      pill: 'red',
    });
  });

  test('cash swept beside a card the card already covered: the card line says paid', () => {
    expect(factsFor(50_00, 130_00, 50_00, { count: 3, cards: [CARD_PAID, VISA_PAID] })).toEqual({
      count: 3,
      activity: -180_00,
      available: -180_00,
      cash: 50_00,
      card: 130_00,
      cards: [CARD_PAID, VISA_PAID],
      sweep: 50_00,
      consequence: 'swept',
      cardPart: 'paid',
      pill: 'red',
    });
  });

  test('cash spending the policy already took this month: charged now, nothing swept', () => {
    // The owner may switch the uncategorized policy so the money leaves THIS
    // month's Ready to Assign instead of next month's. The row then has a cash
    // side but a zero sweep, and the sentence must say so — never "next month".
    const facts = factsFor(50_00, 0, 0);
    expect(facts.consequence).toBe('chargedNow');
    expect(facts.sweep).toBe(0);
    expect(facts.cash).toBe(50_00);
  });

  test('the two sides are the row: cash plus card equal the money it holds', () => {
    const facts = factsFor(50_00, 130_00, 180_00, { count: 3, cards: [CARD, VISA] });
    expect(facts.cash + facts.card).toBe(-facts.available);
    expect(facts.cards.reduce((sum, c) => sum + c.spend, 0)).toBe(facts.card);
    expect(facts.cards.reduce((sum, c) => sum + c.count, 0)).toBeLessThanOrEqual(facts.count);
  });

  test("a part's sweep never exceeds its own spending", () => {
    const facts = factsFor(50_00, 130_00, 180_00, { count: 3, cards: [CARD, VISA] });
    expect(facts.sweep).toBeLessThanOrEqual(facts.cash + facts.card);
    for (const c of facts.cards) expect(c.swept).toBeLessThanOrEqual(c.spend);
  });
});

describe('uncategorizedConsequence', () => {
  test('cash swept to next month', () => {
    expect(uncategorizedConsequence({ cash: 50_00, card: 0, sweep: 50_00 })).toBe('swept');
  });

  test('card debt swept to next month is swept too', () => {
    expect(uncategorizedConsequence({ cash: 0, card: 130_00, sweep: 130_00 })).toBe('swept');
  });

  test('cash already charged to this month: nothing swept', () => {
    expect(uncategorizedConsequence({ cash: 50_00, card: 0, sweep: 0 })).toBe('chargedNow');
  });

  test('card spending the card covered: nothing leaves next month', () => {
    expect(uncategorizedConsequence({ cash: 0, card: 130_00, sweep: 0 })).toBe('owedNothing');
  });

  test('cash swept with card spending beside it is still "swept"; the card line is separate', () => {
    expect(uncategorizedConsequence({ cash: 50_00, card: 130_00, sweep: 180_00 })).toBe('swept');
  });
});

// ---------------------------------------------------------------------------
// budget-4u4d item 3: with an account chip on, the row is that account's own
// uncategorized money, so the filtered page still adds up.
// ---------------------------------------------------------------------------

describe('one account at a time', () => {
  /** vzyx-6's engine month, read back through the rule (Visa owes its 60). */
  const bm: BudgetMonth = month({}, JUN, {
    uncategorized: { activity: -135_00, available: -135_00, cashOverspend: 75_00, creditOverspend: 60_00 },
    breakdown: {
      count: 4,
      cash: 75_00,
      credit: 60_00,
      accounts: [
        { accountId: 'Itau', spend: 50_00, count: 2, swept: 50_00 },
        { accountId: 'Carteira', spend: 25_00, count: 1, swept: 25_00 },
      ],
      cards: [{ accountId: 'Visa', spend: 60_00, count: 1, swept: 60_00 }],
      sweep: 135_00,
    },
  });

  test("a cash account's share is its own spending, swept, red", () => {
    expect(uncategorizedFacts(bm, 'Itau')).toEqual({
      count: 2,
      activity: -50_00,
      available: -50_00,
      cash: 50_00,
      card: 0,
      cards: [],
      sweep: 50_00,
      consequence: 'swept',
      cardPart: null,
      pill: 'red',
    });
  });

  test("a card's share is that card's debt, swept from next month, credit", () => {
    expect(uncategorizedFacts(bm, 'Visa')).toEqual({
      count: 1,
      activity: -60_00,
      available: -60_00,
      cash: 0,
      card: 60_00,
      cards: [{ accountId: 'Visa', spend: 60_00, count: 1, swept: 60_00 }],
      sweep: 60_00,
      consequence: 'swept',
      cardPart: null,
      pill: 'credit',
    });
  });

  test('an account with nothing uncategorized has no row, and "no account" never does', () => {
    expect(uncategorizedFacts(bm, 'Poupanca')).toBeNull();
    expect(uncategorizedFacts(bm, ACCOUNT_NONE)).toBeNull();
    expect(uncategorizedFacts(bm, ACCOUNT_ALL)?.count).toBe(4);
  });

  test("the accounts' shares add up to the whole row, to the cent", () => {
    const parts = ['Itau', 'Carteira', 'Visa'].map((id) => uncategorizedFacts(bm, id)!);
    const whole = uncategorizedFacts(bm)!;
    expect(parts.reduce((sum, p) => sum + p.activity, 0)).toBe(whole.activity);
    expect(parts.reduce((sum, p) => sum + p.cash + p.card, 0)).toBe(whole.cash + whole.card);
    expect(parts.reduce((sum, p) => sum + p.count, 0)).toBe(whole.count);
    expect(parts.reduce((sum, p) => sum + p.sweep, 0)).toBe(whole.sweep);
  });
});

// The engine's own months: the policy it runs today, read back through the rule.
describe('the consequence the engine produces', () => {
  test("today's cash policy sweeps next month's Ready to Assign", () => {
    const bm = month({}, JUN, {
      uncategorized: { activity: -80_00, available: -80_00, cashOverspend: 80_00 },
      breakdown: { count: 1, cash: 80_00, credit: 0, cards: [], sweep: 80_00 },
    });
    expect(uncategorizedFacts(bm)?.consequence).toBe('swept');
  });

  test('card-only debt is swept from next month, never from this one', () => {
    const bm: BudgetMonth = month({}, JUN, {
      uncategorized: { activity: -100_00, available: -100_00, creditOverspend: 100_00 },
      breakdown: { count: 1, cash: 0, credit: 100_00, cards: [CARD], sweep: 100_00 },
    });
    expect(uncategorizedFacts(bm)?.consequence).toBe('swept');
  });

  test('card-only spending the card covered claims only that nothing was charged', () => {
    const bm: BudgetMonth = month({}, JUN, {
      uncategorized: { activity: -100_00, available: -100_00, creditOverspend: 100_00 },
      breakdown: { count: 1, cash: 0, credit: 100_00, cards: [CARD_PAID], sweep: 0 },
    });
    expect(uncategorizedFacts(bm)?.consequence).toBe('owedNothing');
  });
});
