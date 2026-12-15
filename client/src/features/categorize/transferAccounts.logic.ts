/**
 * The Transfers tab's account sub-tabs: which transfer questions involve an
 * account (on either side), how many each account has, which accounts get a
 * sub-tab and which one opens. Wire-typed view logic, so it lives beside the
 * screen.
 */

import type { TransferSuggestion } from '@/budget/data/api';

import type { TransferGroupView } from './transfer.logic';

/** Every account a matcher suggestion names: its own row's and each candidate other side's. */
function suggestionAccounts(suggestion: TransferSuggestion): Set<string> {
  return new Set([suggestion.leg.account_id, ...suggestion.candidates.map((leg) => leg.account_id)]);
}

/** Whether a Jev pair moves money in or out of the account: its rows' own account or the one it names. */
function groupTouches(group: TransferGroupView, accountId: string): boolean {
  return group.transferAccountId === accountId || group.items.some((item) => item.account_id === accountId);
}

/** The transfer questions where the account is on either side; the Jev pairs keep their totals. */
export function transfersForAccount(
  groups: readonly TransferGroupView[],
  suggestions: readonly TransferSuggestion[],
  accountId: string,
): { groups: TransferGroupView[]; suggestions: TransferSuggestion[] } {
  return {
    groups: groups.filter((group) => groupTouches(group, accountId)),
    suggestions: suggestions.filter((suggestion) => suggestionAccounts(suggestion).has(accountId)),
  };
}

export interface TransferAccountTab {
  id: string;
  name: string;
  /** Jev's answers plus the matcher's suggestions that involve this account. */
  count: number;
}

/**
 * One sub-tab per account of the budget that has something to answer, in the
 * budget's account order. A transfer joins two accounts, so it counts on both
 * sides' tabs. The selected account keeps its tab (at 0) after its last
 * question is answered, so the view does not jump away under the person.
 */
export function transferAccountTabs(
  accounts: readonly { id: string; name: string }[],
  groups: readonly TransferGroupView[],
  suggestions: readonly TransferSuggestion[],
  selected: string | null,
): TransferAccountTab[] {
  const named = suggestions.map(suggestionAccounts);
  return accounts.flatMap((account) => {
    const answers = groups
      .filter((group) => groupTouches(group, account.id))
      .reduce((sum, group) => sum + group.items.length, 0);
    const count = answers + named.filter((ids) => ids.has(account.id)).length;
    return count > 0 || account.id === selected ? [{ id: account.id, name: account.name, count }] : [];
  });
}

/**
 * The account the tab shows: the one asked for (the URL) when it has a sub-tab,
 * else the first with something to answer; null when no account has anything.
 */
export function pickTransferAccount(tabs: readonly TransferAccountTab[], requested: string | null): string | null {
  if (requested && tabs.some((tab) => tab.id === requested)) return requested;
  return tabs.find((tab) => tab.count > 0)?.id ?? null;
}
