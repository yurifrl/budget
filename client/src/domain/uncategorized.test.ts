/**
 * The Plan's automatic "Uncategorized Transactions" row (YNAB parity §3,
 * budget-vzyx): how many transactions it covers, what its money is made of, the
 * colour of its AVAILABLE pill and the one sentence about Ready to Assign. Pure
 * — every number is the engine's, so the count can never drift from the amount.
 */
import { describe, expect, test } from 'bun:test';

import { JUN, month } from './__fixtures__/plan.fixtures';
import { uncategorizedFacts } from './uncategorized';

const CARD = { accountId: 'Card', spend: 100_00, count: 1 };
const VISA = { accountId: 'Visa', spend: 30_00, count: 1 };

describe('uncategorizedFacts', () => {
  test('a month with no uncategorized transaction has no row', () => {
    expect(uncategorizedFacts(month({}, JUN))).toBeNull();
  });

  test('cash spending: the count from the legs, the cash side, a red pill', () => {
    const bm = month({}, JUN, {
      uncategorized: { activity: -50_00, available: -50_00, cashOverspend: 50_00 },
      breakdown: { count: 2, cash: 50_00, credit: 0, cards: [], sweep: 50_00 },
    });
    // Money that leaves the plan next month is a cash overspend: red, as on any
    // category row (the grid's own precedence: cash wins over card).
    expect(uncategorizedFacts(bm)).toEqual({
      count: 2,
      activity: -50_00,
      available: -50_00,
      cash: 50_00,
      card: 0,
      cards: [],
      sweep: 50_00,
      consequence: 'swept',
      pill: 'red',
    });
  });

  test('card spending: debt with no cash behind it, the card side, a credit pill, charged at once', () => {
    const bm = month({}, JUN, {
      uncategorized: { activity: -130_00, available: -130_00, creditOverspend: 130_00 },
      breakdown: { count: 2, cash: 0, credit: 130_00, cards: [CARD, VISA], sweep: 0 },
    });
    expect(uncategorizedFacts(bm)).toEqual({
      count: 2,
      activity: -130_00,
      available: -130_00,
      cash: 0,
      card: 130_00,
      cards: [CARD, VISA],
      sweep: 0,
      consequence: 'charged',
      pill: 'credit',
    });
  });

  test('cash and cards in one month: red, swept, and both sides kept apart', () => {
    const bm = month({}, JUN, {
      uncategorized: { activity: -180_00, available: -180_00, cashOverspend: 50_00, creditOverspend: 130_00 },
      breakdown: { count: 3, cash: 50_00, credit: 130_00, cards: [CARD, VISA], sweep: 50_00 },
    });
    expect(uncategorizedFacts(bm)).toEqual({
      count: 3,
      activity: -180_00,
      available: -180_00,
      cash: 50_00,
      card: 130_00,
      cards: [CARD, VISA],
      sweep: 50_00,
      consequence: 'swept',
      pill: 'red',
    });
  });

  test('the two sides are the row: cash plus card equal the money it holds', () => {
    const bm = month({}, JUN, {
      uncategorized: { activity: -180_00, available: -180_00, cashOverspend: 50_00, creditOverspend: 130_00 },
      breakdown: { count: 3, cash: 50_00, credit: 130_00, cards: [CARD, VISA], sweep: 50_00 },
    });
    const facts = uncategorizedFacts(bm)!;
    expect(facts.cash + facts.card).toBe(-facts.available);
    expect(facts.cards.reduce((sum, c) => sum + c.spend, 0)).toBe(facts.card);
    expect(facts.cards.reduce((sum, c) => sum + c.count, 0)).toBeLessThanOrEqual(facts.count);
  });
});
