/**
 * The Transfers tab (budget-8l4p, budget-zxip): one card per COUNTERPARTY
 * when the rows' metadata names one, else per PAYEE whose waiting rows look
 * like transfers (the matcher's suggestions and the payee's transfer answer),
 * bulk only, plus the "Assigned" list of steps that can still be taken back.
 * The account sub-tabs are gone: a payee's rows can span accounts and the
 * transfer answer never narrows matching.
 */

import { StyleSheet, Text, View } from 'react-native';

import type { Account } from '@/domain/types';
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
  accounts,
}: {
  transfers: TransferPayeesState;
  accounts: readonly Account[];
}) {
  const targets = targetAccounts(accounts);
  const { groups, loading, failed } = transfers;

  return (
    <View style={styles.wrap}>
      {failed ? (
        <View style={styles.failure}>
          <Text style={styles.muted}>{t('transferPayee.failed')}</Text>
          <GhostButton label={t('transferPayee.retry')} onPress={transfers.retry} />
        </View>
      ) : null}

      {loading && groups.length === 0 ? (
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
                group={group}
                targets={targets}
                busy={loading}
                onTransfer={(accountId) => transfers.transfer(group, accountId)}
                onNotTransfer={(accountId) => transfers.notTransfer(group, accountId)}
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
