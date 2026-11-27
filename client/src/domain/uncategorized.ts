/**
 * The Plan's automatic "Uncategorized Transactions" row (YNAB parity §3,
 * budget-vzyx): how many transactions the row covers, what its money is made of,
 * the colour of its AVAILABLE pill, and which consequence sentence the month
 * earned.
 *
 * Everything here reads the engine's month. The count, the cash/card splits and
 * the sweep come from the same legs that made the row's amount, so the number
 * next to the name can never drift from the money beside it; the policy choice
 * stays in `zeroSum`, where the sweeping happens.
 *
 * One rule narrows the row to an account chip (budget-4u4d item 3): with one
 * account selected the row is that account's own uncategorized transactions, so
 * the filtered page still adds up to what the account shows.
 */
import { ACCOUNT_ALL, ACCOUNT_NONE, type AccountFilter } from './accountFilter';
import type { BudgetMonth, UncategorizedBreakdown, UncategorizedPart } from './zeroSum';
import type { Cents, FundingState } from './types';

/**
 * Which sentence the detail says about Ready to Assign, decided by what the
 * engine's policy did with the money the row holds:
 *
 * - `swept` — the row's cash part is taken off NEXT month's Ready to Assign
 *   (today's policy in `zeroSum`).
 * - `chargedNow` — there is cash spending, but nothing is swept, so the money
 *   left THIS month's Ready to Assign instead (the policy's other setting).
 * - `cardOnly` — the row is card debt: no cash behind it, Ready to Assign
 *   untouched, the card payment carries it.
 */
export type UncategorizedConsequence = 'swept' | 'chargedNow' | 'cardOnly';

/** What the row, its pill and its detail draw. */
export interface UncategorizedFacts {
  /** Transactions the row covers; a split transaction counts once. */
  count: number;
  /** The row's Activity and Available, as the grid shows them. */
  activity: Cents;
  available: Cents;
  /** Cash spending inside the row, positive cents. */
  cash: Cents;
  /** Card spending inside the row, positive cents. */
  card: Cents;
  /** The cards that made the card side, biggest spend first. */
  cards: readonly UncategorizedPart[];
  /** What the policy takes off next month's Ready to Assign, positive cents. */
  sweep: Cents;
  consequence: UncategorizedConsequence;
  /** Card spending beside a cash side: the detail adds one line about the card. */
  cardPart: boolean;
  /** The AVAILABLE pill: cash overspend is red, card debt takes the credit style. */
  pill: Extract<FundingState, 'red' | 'credit'>;
}

/** The row's money on one account selection, before the facts are drawn. */
interface RowParts {
  count: number;
  cash: Cents;
  card: Cents;
  accounts: readonly UncategorizedPart[];
  cards: readonly UncategorizedPart[];
}

/** The parts of one side filed under `account` (all of them for `ACCOUNT_ALL`). */
function sideInAccount(
  side: readonly UncategorizedPart[],
  account: AccountFilter,
): readonly UncategorizedPart[] {
  if (account === ACCOUNT_ALL) return side;
  return side.filter((p) => p.accountId === account);
}

/**
 * The row's money on `account`: the whole row for `ACCOUNT_ALL` — the engine's
 * own totals, the same ones the plan's columns add up — that account's own
 * uncategorized transactions for an account id, and nothing for `ACCOUNT_NONE`,
 * where the row is never filed. A transaction lives on one account, so at most
 * one of the two sides matches.
 */
function rowParts(breakdown: UncategorizedBreakdown, account: AccountFilter): RowParts | null {
  if (account === ACCOUNT_NONE) return null;
  if (account === ACCOUNT_ALL) {
    return {
      count: breakdown.count,
      cash: breakdown.cash,
      card: breakdown.credit,
      accounts: breakdown.accounts,
      cards: breakdown.cards,
    };
  }
  const accounts = sideInAccount(breakdown.accounts, account);
  const cards = sideInAccount(breakdown.cards, account);
  const count = accounts[0]?.count ?? cards[0]?.count ?? 0;
  // One side's spend is that side's parts; the other side has no part here.
  const cash = accounts.reduce((sum, p) => sum + p.spend, 0);
  const card = cards.reduce((sum, p) => sum + p.spend, 0);
  return { count, cash, card, accounts, cards };
}

/**
 * The row's facts, or null when the selection has no uncategorized transaction
 * on it and the row is absent — as in YNAB, and as on a month whose
 * uncategorized money another account holds.
 */
export function uncategorizedFacts(bm: BudgetMonth, account: AccountFilter = ACCOUNT_ALL): UncategorizedFacts | null {
  const breakdown = bm.uncategorizedBreakdown;
  const parts = rowParts(breakdown, account);
  if (!parts) return null;
  const { count, cash, card, cards } = parts;
  if (count === 0) return null;
  // The row never carries: what it holds is what this month's uncategorized
  // legs took out of the plan. `|| 0` keeps it at +0, never -0.
  const out = -(cash + card) || 0;
  // The policy sweeps the cash side whole or not at all, so the part of the
  // sweep an account owns is its own cash spending — and nothing on a month the
  // policy charged instead of sweeping.
  const sweep = account === ACCOUNT_ALL ? breakdown.sweep : breakdown.sweep === 0 ? 0 : cash;
  return {
    count,
    activity: out,
    available: out,
    cash,
    card,
    cards,
    sweep,
    consequence: uncategorizedConsequence({ cash, card, sweep }),
    cardPart: cash > 0 && card > 0,
    pill: cash > 0 ? 'red' : 'credit',
  };
}

/**
 * The consequence rule on its own, so it is a rule and not a ternary buried in
 * the row's facts: a row with no cash side can only be card debt, and cash
 * spending is judged by whether the policy swept it into next month.
 */
export function uncategorizedConsequence({
  cash,
  sweep,
}: {
  cash: Cents;
  card: Cents;
  sweep: Cents;
}): UncategorizedConsequence {
  if (cash === 0) return 'cardOnly';
  return sweep > 0 ? 'swept' : 'chargedNow';
}
