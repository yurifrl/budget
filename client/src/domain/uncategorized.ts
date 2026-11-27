/**
 * The Plan's automatic "Uncategorized Transactions" row (YNAB parity §3,
 * budget-vzyx): how many transactions the row covers, what its money is made of,
 * the colour of its AVAILABLE pill, and which consequence sentence the month
 * earned.
 *
 * Everything here reads the engine's month. The count, the card split and the
 * sweep come from the same legs that made the row's amount, so the number next
 * to the name can never drift from the money beside it; the policy choice stays
 * in `zeroSum`, where the sweeping happens.
 */
import type { BudgetMonth, UncategorizedCard } from './zeroSum';
import type { Cents, FundingState } from './types';

/**
 * Which sentence the detail says about Ready to Assign, decided by what the
 * engine's policy did with this month's uncategorized money: its cash part is
 * swept into next month (`swept`), or the money was card spending and is
 * charged at once (`charged`). The two variants are the only ones the policy
 * in `zeroSum` can produce.
 */
export type UncategorizedConsequence = 'swept' | 'charged';

/** What the row, its pill and its detail draw. */
export interface UncategorizedFacts {
  /** Transactions the row covers; a split transaction counts once. */
  count: number;
  /** The row's Activity and Available, as the grid shows them. */
  activity: Cents;
  available: Cents;
  /** Cash spending inside the row, positive cents (`cashOverspend`). */
  cash: Cents;
  /** Card spending inside the row, positive cents (`creditOverspend`). */
  card: Cents;
  /** The cards that made the card side, biggest spend first. */
  cards: readonly UncategorizedCard[];
  /** What the policy takes off next month's Ready to Assign, positive cents. */
  sweep: Cents;
  consequence: UncategorizedConsequence;
  /** The AVAILABLE pill: cash overspend is red, card debt takes the credit style. */
  pill: Extract<FundingState, 'red' | 'credit'>;
}

/**
 * The row's facts, or null when the month has no uncategorized transaction and
 * the row is absent, as in YNAB.
 */
export function uncategorizedFacts(bm: BudgetMonth): UncategorizedFacts | null {
  const breakdown = bm.uncategorizedBreakdown;
  if (breakdown.count === 0) return null;
  const { cashOverspend: cash, creditOverspend: card } = bm.uncategorized;
  const sweep = breakdown.sweep;
  return {
    count: breakdown.count,
    activity: bm.uncategorized.activity,
    available: bm.uncategorized.available,
    cash,
    card,
    cards: breakdown.cards,
    sweep,
    consequence: sweep > 0 ? 'swept' : 'charged',
    pill: cash > 0 ? 'red' : 'credit',
  };
}
