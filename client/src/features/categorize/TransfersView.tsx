/**
 * The Transfers tab: one sub-tab per account with transfer questions waiting
 * (Jev's answers and the matcher's suggestions where the account is on either
 * side), each with its count, and the selected account's cards below. The
 * selected account lives in the URL (`?with=<id>`); with none named, the
 * first account with something to answer opens and is written there, so a
 * reload keeps it and answering its last question does not jump away.
 */

import { useEffect } from 'react';
import { StyleSheet, View } from 'react-native';

import type { RowSelection } from '@/ui/useRowSelection';

import { EmptyNote } from './CategorizeBits';
import { t } from './i18n';
import { TabSegments } from './TabSegments';
import { TransferSection } from './TransferSection';
import type { CategorizeTransfers } from './useCategorizeTransfers';
import type { TransferTab } from './useTransferTab';

export function TransfersView({
  transfers,
  tab,
  account,
  onAccount,
  isPhone,
  selection,
}: {
  transfers: CategorizeTransfers;
  /** The sub-tabs and the selected account's cards (the page owns them). */
  tab: TransferTab;
  /** The account the URL names; null when none is. */
  account: string | null;
  onAccount: (accountId: string) => void;
  isPhone: boolean;
  /** Multi-select of the rows shown. */
  selection: RowSelection;
}) {
  const { tabs, selected, loading, failed } = tab;
  useEffect(() => {
    if (!loading && selected && selected !== account) onAccount(selected);
  }, [loading, selected, account, onAccount]);

  const nothing = tab.groups.length === 0 && tab.pairs.length === 0;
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
        groups={tab.groups}
        pairs={tab.pairs}
        rowCount={tab.picks.length}
        isPhone={isPhone}
        selection={selection}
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
