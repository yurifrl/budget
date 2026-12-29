/**
 * The Transfers tab (budget-8l4p, budget-zxip): one card per COUNTERPARTY
 * when the rows' bank data names one, else per PAYEE whose waiting rows look
 * like transfers (the matcher's suggestions and the payee's transfer answer),
 * bulk only, after the pairs the bank data names (budget-ivus), plus the "Assigned" list of steps that can still be taken back.
 * The account sub-tabs are gone: a payee's rows can span accounts and the
 * transfer answer never narrows matching.
 */

import { StyleSheet, Text, View } from 'react-native';

import type { Account } from '@/domain/types';
import { IdentitySection, isIdentitySuggestion, type TransfersState } from '@/features/transfers';
import { Glyph, r } from '@/ui/ReviewControls';
import { GhostButton } from '@/ui/bits';
import { colors } from '@/ui/theme';

import { AssignedList } from './AssignedList';
import { t } from './i18n';
import { TransferPayeeCard } from './TransferPayeeCard';
import { targetAccounts, transferCountLabel } from './transferPayees.logic';
import type { TransferPayeesState } from './useTransferPayees';

export function TransfersView({
  transfers,
  suggestions,
  accounts,
  onShowBankData,
}: {
  transfers: TransferPayeesState;
  suggestions: TransfersState;
  accounts: readonly Account[];
  /** Scroll to the bank-data section, the first thing on the page. */
  onShowBankData: () => void;
}) {
  const targets = targetAccounts(accounts);
  const { groups } = transfers;
  // A row matched by identity may be on no payee card, so a failed read of either list is a failure of the page.
  const failed = transfers.failed || suggestions.failed;
  const loading = transfers.loading || suggestions.loading;
  const identity = suggestions.scoped.filter(isIdentitySuggestion);
  const retry = () => {
    transfers.retry();
    suggestions.retry();
  };

  return (
    <View style={styles.wrap}>
      {failed ? (
        <View style={styles.failure}>
          <Text style={styles.muted}>{t('transferPayee.failed')}</Text>
          <GhostButton label={t('transferPayee.retry')} onPress={retry} />
        </View>
      ) : null}

      <IdentitySection suggestions={identity} actions={suggestions} />

      {groups.length === 0 && (identity.length > 0 || failed) ? null : loading && groups.length === 0 ? (
        <Text style={styles.muted}>{t('queue.loading')}</Text>
      ) : groups.length === 0 ? (
        <View style={[r.panel, r.center, { paddingVertical: 48 }]}>
          <Glyph name="check-circle-outline" color={colors.mint} size={44} />
          <Text style={r.heading}>{t('review.done')}</Text>
          <Text style={r.note}>{t('transfers.empty')}</Text>
        </View>
      ) : (
        <>
          <View style={r.inline}>
            <Glyph name="swap-horizontal-circle-outline" color={colors.violetLight} size={28} />
            <Text style={[r.sub, r.flex]}>{t('review.pending')}</Text>
            <Text style={r.note}>{transferCountLabel(transfers.header)}</Text>
          </View>
          <View style={styles.list}>
            {groups.map((group) => (
              <TransferPayeeCard
                key={group.key}
                budgetId={transfers.budgetId}
                group={group}
                targets={targets}
                busy={loading}
                onTransfer={(accountId) => transfers.transfer(group, accountId)}
                onNotTransfer={(accountId) => transfers.notTransfer(group, accountId)}
                onShowBankData={onShowBankData}
                onCreatePeers={(accountId, accountName) => transfers.createPeers(group, accountId, accountName)}
              />
            ))}
          </View>
        </>
      )}

      <AssignedList assignments={transfers.assignments} onUndo={(id) => transfers.undoAssignment(id)} />
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { gap: 12 },
  list: { gap: 10 },
  lead: { color: colors.muted, fontSize: 12 },
  muted: { color: colors.muted, fontSize: 12 },
  failure: { flexDirection: 'row', alignItems: 'center', gap: 8, flexWrap: 'wrap' },
});
