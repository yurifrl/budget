/**
 * The Transfers tab: one sub-tab per account with transfer questions waiting
 * (sources, the matcher's pairs and Jev's answers where the account is on
 * either side), each with its count, and the selected account's questions
 * below: first its sources (rows the bank calls a transfer to yourself with no
 * other side, one card per account, direction and bank text, answered at once),
 * then the pairs and Jev's cards, then what was assigned and can be taken back.
 * The selected account lives in the URL (`?with=<id>`); with none named, the
 * first account with something to answer opens and is written there, so a
 * reload keeps it and answering its last question does not jump away.
 */

import { useEffect } from 'react';
import { StyleSheet, Text, View } from 'react-native';

import { colors } from '@/ui/theme';

import { AssignedList } from './AssignedList';
import { EmptyNote } from './CategorizeBits';
import { t } from './i18n';
import { SourceCard } from './SourceCard';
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
}: {
  transfers: CategorizeTransfers;
  /** The sub-tabs and the selected account's questions (the page owns them). */
  tab: TransferTab;
  /** The account the URL names; null when none is. */
  account: string | null;
  onAccount: (accountId: string) => void;
  isPhone: boolean;
}) {
  const { tabs, selected, loading, failed } = tab;
  useEffect(() => {
    if (!loading && selected && selected !== account) onAccount(selected);
  }, [loading, selected, account, onAccount]);

  const nothing = tab.sources.length === 0 && tab.groups.length === 0 && tab.pairs.length === 0;
  const selectedName = tabs.find((tab) => tab.id === selected)?.name ?? '';
  const matcher = transfers.matcherState;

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
      {tab.sources.length > 0 ? (
        <View style={styles.section}>
          <Text style={styles.sub}>{t('source.heading')}</Text>
          <Text style={styles.lead}>{t('source.lead')}</Text>
          {tab.sources.map(({ source, targets, initial }) => (
            <SourceCard
              // A new set of rows (one assigned or left the list) starts the card afresh.
              key={`${source.key}:${source.rows.length}`}
              source={source}
              targets={targets}
              initial={initial}
              actions={matcher}
            />
          ))}
        </View>
      ) : null}
      <TransferSection transfers={transfers} groups={tab.groups} pairs={tab.pairs} isPhone={isPhone} />
      {nothing && !loading && !failed ? (
        <EmptyNote
          text={selected ? t('transfers.accountEmpty', { account: selectedName }) : t('transfers.empty')}
        />
      ) : null}
      <AssignedList assignments={tab.assignments} onUndo={(id) => void matcher.undoAssignment(id)} />
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { gap: 12 },
  section: { gap: 8 },
  sub: { color: colors.faint, fontSize: 10, fontWeight: '700', letterSpacing: 0.7, marginTop: 2 },
  lead: { color: colors.muted, fontSize: 12 },
});
