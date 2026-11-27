/**
 * The account view of the Plan's ONE engine month: a cash account's balance, the
 * money its categories hold, and the difference — the account's own Ready to
 * Assign. It is a VIEW, not a second ledger: every figure is read from
 * `computeBudgetMonth` plus the account's ledger balance, and the rule is one
 * line (`ready = balance − inCategories`), so Ready to Assign + every Available
 * on the page equals the Balance to the cent in every month, by construction
 * (docs/decisions.md, "Plan account label").
 *
 * In categories is what the page's own Available column reads for the chip: the
 * Available of the categories filed under the account PLUS its Uncategorized
 * row, which the page draws as the first row. The header therefore shows the
 * same figure as the column and Ready to assign is simply the rest of the
 * balance — the uncategorized cash is already out of the balance and counted
 * once, in the row.
 *
 * A card is not netted against cash: its header shows Debt, Set aside for
 * payment (its payment envelope's Available) and Still to fund (the engine's
 * underfunded). A card never gets a "Ready to assign".
 *
 * PURE.
 */
import { ACCOUNT_ALL, ACCOUNT_NONE, categoryInAccount, type AccountFilter, type AccountOwners } from './accountFilter';
import { transactionActivity } from './engine';
import { monthOfDate } from './format';
import { isCardAccount } from './payments';
import { uncategorizedFacts } from './uncategorized';
import type { Account, Budget, Category, Cents, MonthKey } from './types';
import { categoryFigures, type BudgetMonth } from './zeroSum';

/** Which header the Plan shows above the grid. */
export type AccountViewKind = 'budget' | 'none' | 'cash' | 'card';

export interface AccountView {
  kind: AccountViewKind;
  /** The selected account for 'cash' / 'card'; null for the two non-account views. */
  account: Account | null;
  /** Cash: ledger balance at the end of the viewed month (the rail's figure when nothing is dated ahead). Cents. */
  balance: Cents;
  /**
   * Cash / none: what the page's Available column reads for this chip — the
   * categories filed here plus the account's Uncategorized row. Cents.
   */
  inCategories: Cents;
  /** Cash: balance − inCategories, the account's own Ready to Assign. Negative = the page exceeds the account. Cents. */
  ready: Cents;
  /** Cash: this account's uncategorized spending the header counts inside `inCategories` (positive). Cents. */
  uncategorized: Cents;
  /** Card: debt = max(0, −balance). Cents. */
  debt: Cents;
  /** Card: the payment envelope's Available — money already set aside. Cents. */
  setAside: Cents;
  /** Card: still to fund = the envelope's underfunded. Cents. */
  stillToFund: Cents;
  /** The month's budget-wide Ready to Assign, so the header can say when the account's differs. Cents. */
  budgetReady: Cents;
}

/**
 * The account's ledger balance at the END of `month`: the stored balance (which
 * is every non-upcoming row of every date) minus the rows dated after the month.
 * The engine's month is the plan's slice of time, so month-end is the balance
 * that slice of cash belongs to.
 */
export function balanceAtMonthEnd(
  budget: Budget,
  account: Pick<Account, 'id' | 'clearedBalance' | 'unclearedBalance'>,
  month: MonthKey,
): Cents {
  let balance = account.clearedBalance + account.unclearedBalance;
  for (const t of budget.transactions) {
    if (t.upcoming || t.accountId !== account.id || monthOfDate(t.date) <= month) continue;
    balance -= transactionActivity(t);
  }
  return balance;
}

/** Every live category filed under `account` — the set the cash rule and the person-narrowed summary share. */
export function categoriesInAccount(budget: Budget, account: AccountFilter, owners: AccountOwners): Category[] {
  return budget.categories.filter((c) => categoryInAccount(account, c, owners));
}

/**
 * The account header for the selected chip. The cash rule holds on the WHOLE
 * account: a second person filter narrows what the grid lists, not what the
 * account holds — otherwise Ready to assign + In categories would stop being the
 * account's balance.
 */
export function accountView(budget: Budget, bm: BudgetMonth, account: AccountFilter, owners: AccountOwners): AccountView {
  const base: AccountView = {
    kind: 'budget',
    account: null,
    balance: 0,
    inCategories: 0,
    uncategorized: 0,
    ready: bm.readyToAssign,
    debt: 0,
    setAside: 0,
    stillToFund: 0,
    budgetReady: bm.readyToAssign,
  };
  if (account === ACCOUNT_ALL) return base;
  const inCategories = categoriesInAccount(budget, account, owners).reduce(
    (sum, c) => sum + categoryFigures(bm, c.id).available,
    0,
  );
  // Rows filed under no label net against no account: there is nothing to be
  // ready with, so the header shows only what the categories hold.
  if (account === ACCOUNT_NONE) return { ...base, kind: 'none', inCategories, ready: 0 };
  const found = budget.accounts.find((a) => a.id === account);
  if (!found) return base;
  const balance = balanceAtMonthEnd(budget, found, bm.month);
  if (!isCardAccount(found)) {
    // The page's first row is this account's uncategorized spending with no
    // category, so the header counts it in `inCategories` — the page's own
    // Available column — instead of adding it back after the fact.
    const uncategorized = uncategorizedFacts(bm, found.id)?.cash ?? 0;
    const held = inCategories - uncategorized;
    return {
      ...base,
      kind: 'cash',
      account: found,
      balance,
      inCategories: held,
      ready: balance - held,
      uncategorized,
    };
  }
  // The engine keeps one envelope per card, under the payment category's id or `card:<id>`.
  const envelope = Object.values(bm.payments).find((p) => p.accountId === found.id);
  return {
    ...base,
    kind: 'card',
    account: found,
    balance,
    inCategories,
    debt: Math.max(0, -balance),
    setAside: envelope?.available ?? 0,
    stillToFund: envelope?.underfunded ?? 0,
  };
}
