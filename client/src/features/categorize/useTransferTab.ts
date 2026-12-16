/**
 * The Transfers tab's account sub-tab and what it shows: one sub-tab per
 * account with transfer questions waiting, the selected one (from the URL, or
 * the first), and its cards: the matcher's pairs and Jev's groups. The page
 * owns it (not the view) so the rows drawn are known where the selection bar
 * lives: they are what a multi-select reaches on this tab, in draw order.
 */

import { useMemo } from 'react';

import { suggestionPairs } from '@/features/transfers';
import { useBudgetModel } from '@/state/useBudgetModel';

import { pickTransferAccount, transferAccountTabs, transfersForAccount } from './transferAccounts.logic';
import { transferPicks } from './transferSelection.logic';
import type { CategorizeTransfers } from './useCategorizeTransfers';

export function useTransferTab({ transfers, account }: { transfers: CategorizeTransfers; account: string | null }) {
  const { budget } = useBudgetModel();
  const accounts = budget?.accounts;
  const tabs = useMemo(
    () => transferAccountTabs(accounts ?? [], transfers.groups, transfers.matcher, account),
    [accounts, transfers.groups, transfers.matcher, account],
  );
  const selected = pickTransferAccount(tabs, account);
  const shown = useMemo(
    () => (selected ? transfersForAccount(transfers.groups, transfers.matcher, selected) : null),
    [selected, transfers.groups, transfers.matcher],
  );
  const groups = useMemo(() => shown?.groups ?? [], [shown]);
  const pairs = useMemo(() => suggestionPairs(shown?.suggestions ?? []), [shown]);
  const picks = useMemo(() => transferPicks(pairs, groups), [pairs, groups]);

  return {
    tabs,
    /** The account whose cards are shown; null when there is none. */
    selected,
    groups,
    pairs,
    /** Every selectable row, in draw order. */
    picks,
    loading: transfers.loading || transfers.matcherLoading || !accounts,
    failed: transfers.failed || transfers.matcherState.failed,
  };
}

export type TransferTab = ReturnType<typeof useTransferTab>;
