/**
 * The Plan's "by account" selection: the chip value and the ONE rule that says
 * which account a row is filed under — built on the label rule both halves
 * share (`@shared/domain/plan-labels`), so the chip row, the grid, the totals
 * and the account header can never disagree about who owns a row.
 *
 * A category row's account is its own `accountId`, else its group's (the label
 * inherits, one level). A card's payment category carries no label of its own in
 * practice, and its envelope is the card's row rather than "no account" money,
 * so an unlabelled payment category is filed under the card it pays. An explicit
 * label always wins over that link.
 *
 * PURE.
 */
import { effectiveAccountId } from '@shared/domain/plan-labels';

import { paymentEnvelopes } from './payments';
import type { Account, Budget, Category, CategoryGroup } from './types';
import type { BudgetMonth } from './zeroSum';

/** Sentinel chips, like the person filter's: everything, or the unlabelled rows. */
export const ACCOUNT_ALL = 'all';
export const ACCOUNT_NONE = 'none';

/** An account chip selection: `ACCOUNT_ALL`, `ACCOUNT_NONE`, or an account id. */
export type AccountFilter = string;

/** The lookups one render needs; build once per budget (`accountOwners`). */
export interface AccountOwners {
  /** Category groups by id; a category whose group is gone has no group label. */
  groups: Map<string, CategoryGroup>;
  /** Payment category id -> the card it pays (`paymentEnvelopes`, spec P8). */
  cards: Map<string, Account>;
}

export function accountOwners(budget: Budget): AccountOwners {
  return {
    groups: new Map(budget.groups.map((g) => [g.id, g])),
    cards: paymentEnvelopes(budget),
  };
}

/** The account a category row is filed under; null = no account. */
export function categoryAccountId(category: Category, owners: AccountOwners): string | null {
  return (
    effectiveAccountId(category, owners.groups.get(category.groupId) ?? null) ??
    owners.cards.get(category.id)?.id ??
    null
  );
}

/** Whether the account selection draws this category. */
export function categoryInAccount(account: AccountFilter, category: Category, owners: AccountOwners): boolean {
  if (account === ACCOUNT_ALL) return true;
  const id = categoryAccountId(category, owners);
  return account === ACCOUNT_NONE ? id === null : id === account;
}

/** A row's account tag: the account it is filed under, and whether the label is its group's. */
export interface AccountTag {
  account: Account;
  /** True when the label is the group's (the category itself carries none). */
  inherited: boolean;
}

/** The tag to draw, or null when it would repeat what the page already says. */
function tagFor(
  account: AccountFilter,
  budget: Budget,
  ownerId: string | null,
  inherited: boolean,
): AccountTag | null {
  if (ownerId === null || account === ownerId) return null;
  const found = budget.accounts.find((a) => a.id === ownerId);
  return found ? { account: found, inherited } : null;
}

/**
 * The tag a category row shows: its own label, else its group's (inherited, so
 * the tag can say the row itself carries none). A payment category labelled
 * through its card gets no tag: the row's name already is the card's.
 */
export function categoryAccountTag(
  account: AccountFilter,
  budget: Budget,
  owners: AccountOwners,
  category: Category,
): AccountTag | null {
  if (category.accountId != null) return tagFor(account, budget, category.accountId, false);
  const inherited = owners.groups.get(category.groupId)?.accountId ?? null;
  return tagFor(account, budget, inherited, true);
}

/** The tag a group header shows for the label its categories inherit. */
export function groupAccountTag(account: AccountFilter, budget: Budget, group: CategoryGroup): AccountTag | null {
  return tagFor(account, budget, group.accountId ?? null, false);
}

/**
 * Whether the account selection draws this ownerless money row
 * (`planMoneyRows`): a payment envelope is its card's, the automatic
 * uncategorized / deleted rows are nobody's.
 */
export function moneyRowInAccount(account: AccountFilter, bm: BudgetMonth, rowId: string): boolean {
  if (account === ACCOUNT_ALL) return true;
  const id = bm.payments[rowId]?.accountId ?? null;
  return account === ACCOUNT_NONE ? id === null : id === account;
}

/** The accounts the chip row offers: open and on budget. */
export function accountChips(budget: Budget): Account[] {
  return budget.accounts.filter((a) => a.onBudget && a.group !== 'CLOSED');
}

/** An account's name; null when the id is null or unknown. */
export function accountName(budget: Budget, id: string | null): string | null {
  return id ? (budget.accounts.find((a) => a.id === id)?.name ?? null) : null;
}

/**
 * The accounts a row's menu offers: the chips, plus the row's own label when it
 * points somewhere the chips do not (a closed or off-budget account), so the
 * menu can always show the label it would clear.
 */
export function accountMenuOptions(budget: Budget, ownAccountId: string | null): Account[] {
  const chips = accountChips(budget);
  if (!ownAccountId || chips.some((a) => a.id === ownAccountId)) return chips;
  const own = budget.accounts.find((a) => a.id === ownAccountId);
  return own ? [own, ...chips] : chips;
}

/** Whether a "No account" chip would have a row to show (any live or archived category without a label). */
export function hasUnlabelledRows(budget: Budget, owners: AccountOwners): boolean {
  return budget.categories.some((c) => categoryAccountId(c, owners) === null);
}
