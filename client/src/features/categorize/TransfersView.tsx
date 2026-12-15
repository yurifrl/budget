/**
 * The Transfers tab: one sub-tab per account with transfer questions waiting
 * (Jev's answers and the matcher's suggestions where the account is on either
 * side), each with its count, and the selected account's cards below. The
 * selected account lives in the URL (`?with=<id>`); with none named, the
 * first account with something to answer opens and is written there, so a
 * reload keeps it and answering its last question does not jump away.
 */

import { useEffect, useMemo } from 'react';
import { StyleSheet, View } from 'react-native';

import { useBudgetModel } from '@/state/useBudgetModel';

import { EmptyNote } from './CategorizeBits';
import { t } from './i18n';
import { TabSegments } from './TabSegments';
import { pickTransferAccount, transferAccountTabs, transfersForAccount } from './transferAccounts.logic';
import { TransferSection } from './TransferSection';
import type { CategorizeTransfers } from './useCategorizeTransfers';

export function TransfersView({
  transfers,
  account,
  onAccount,
  isPhone,
}: {
  transfers: CategorizeTransfers;
  /** The account the URL names; null when none is. */
  account: string | null;
  onAccount: (accountId: string) => void;
  isPhone: boolean;
}) {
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

  const loading = transfers.loading || transfers.matcherLoading || !accounts;
  const failed = transfers.failed || transfers.matcherState.failed;
  useEffect(() => {
    if (!loading && selected && selected !== account) onAccount(selected);
  }, [loading, selected, account, onAccount]);

  const nothing = !shown || (shown.groups.length === 0 && shown.suggestions.length === 0);
  const selectedName = tabs.find((tab) => tab.id === selected)?.name ?? '';

  return (
    <View style={styles.wrap}>
      {tabs.length > 0 ? (
        <TabSegments
          items={tabs.map((tab) => ({ id: tab.id, label: tab.name, count: tab.count }))}
          selected={selected}
          onChange={onAccount}
          accessibilityLabel={t('transfers.accountsLabel')}
        />
      ) : null}
      <TransferSection
        transfers={transfers}
        groups={shown?.groups ?? []}
        suggestions={shown?.suggestions ?? []}
        isPhone={isPhone}
      />
      {nothing && !loading && !failed ? (
        <EmptyNote
          text={selected ? t('transfers.accountEmpty', { account: selectedName }) : t('transfers.empty')}
        />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { gap: 12 },
});
