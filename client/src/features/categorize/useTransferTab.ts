/**
 * The Transfers tab's account sub-tab and what it shows: one sub-tab per
 * account with transfer questions waiting, the selected one (from the URL, or
 * the first), and its content: the sources (rows with no other side, grouped
 * by account, direction and bank text), the matcher's pairs, Jev's groups and
 * the assignments that can still be taken back.
 */

import { useMemo } from 'react';

import { suggestionPairs } from '@/features/transfers';
import { useBudgetModel } from '@/state/useBudgetModel';

import { pickTransferAccount, transferAccountTabs, transfersForAccount } from './transferAccounts.logic';
import { initialTarget, otherSuggestions, sourceTargets, transferSources } from './transferSources.logic';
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
  const sources = useMemo(
    () =>
      transferSources(shown?.suggestions ?? []).map((source) => {
        const targets = sourceTargets(accounts ?? [], source);
        return { source, targets, initial: initialTarget(source, targets) };
      }),
    [shown, accounts],
  );
  const pairs = useMemo(() => suggestionPairs(otherSuggestions(shown?.suggestions ?? [])), [shown]);
  const assignments = useMemo(
    () => transfers.assignments.filter((a) => !selected || a.account_id === selected || a.source_account_id === selected),
    [transfers.assignments, selected],
  );

  return {
    tabs,
    /** The account whose questions are shown; null when there is none. */
    selected,
    sources,
    groups,
    pairs,
    assignments,
    loading: transfers.loading || transfers.matcherLoading || !accounts,
    failed: transfers.failed || transfers.matcherState.failed,
  };
}

export type TransferTab = ReturnType<typeof useTransferTab>;
