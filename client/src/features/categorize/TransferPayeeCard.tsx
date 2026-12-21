/**
 * One card on the Transfers tab (budget-8l4p, budget-zxip): a counterparty
 * group when the rows' metadata names one, else a payee with no counterparty.
 * It shows the rows, their total and date range, how many have a real match,
 * a metadata icon per row with stored metadata, and bulk actions: "Transfer"
 * (or "Rows with this metadata are transfers with <account>" for a counterparty
 * group, which also saves the rule), "Not a transfer", and the explicit,
 * default-off "Create the other side" for unmatched rows in the chosen account.
 */

import { Ionicons } from '@expo/vector-icons';
import { useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { milliToCents } from '@/budget/data/mapping';
import type { Account } from '@/domain/types';
import { GhostButton, IndigoButton } from '@/ui/bits';
import { AccountDropdown } from '@/ui/dropdown/AccountDropdown';
import { useMoneyFormat } from '@/ui/moneyFormat';
import { SelectionCheckbox } from '@/ui/SelectionCheckbox';
import { colors, radius } from '@/ui/theme';

import { t } from './i18n';
import { MetadataModal } from './MetadataModal';
import {
  groupDefaultAccount,
  isMetadataGroup,
  rowMatchLabel,
  unmatchedRowIds,
  type TransferGroupRow,
  type TransferGroupView,
} from './transferPayees.logic';

export function TransferPayeeCard({
  group,
  targets,
  busy,
  onTransfer,
  onNotTransfer,
  onCreatePeers,
}: {
  group: TransferGroupView;
  /** Open on-budget accounts the other side can be created in. */
  targets: Account[];
  busy: boolean;
  onTransfer: (accountId: string | null) => Promise<boolean>;
  onNotTransfer: (accountId: string | null) => Promise<boolean>;
  onCreatePeers: (accountId: string, accountName: string) => Promise<boolean>;
}) {
  const { formatMoney, formatDateShort } = useMoneyFormat();
  const defaultAccountId = groupDefaultAccount(group, targets);
  // Until the person picks an account themselves (including "no account"), the
  // picker follows the default, which can arrive or change on a refetch.
  const [pickedAccountId, setPickedAccountId] = useState<string | null | undefined>(undefined);
  const accountId = pickedAccountId === undefined ? defaultAccountId : pickedAccountId;
  const [showRows, setShowRows] = useState(false);
  const [createOtherSide, setCreateOtherSide] = useState(false);
  const [working, setWorking] = useState<'transfer' | 'not' | 'peers' | null>(null);
  const [viewed, setViewed] = useState<TransferGroupRow | null>(null);

  const count = group.rows.length;
  const unmatched = unmatchedRowIds(group).length;
  const account = accountId ? targets.find((a) => a.id === accountId) ?? null : null;
  const suggested = group.suggested_account_id ? targets.find((a) => a.id === group.suggested_account_id) : null;
  const locked = busy || working !== null;
  const needsAccount = isMetadataGroup(group);
  const actionLabel =
    needsAccount && account ? t('transferPayee.metadataAction', { account: account.name }) : t('transferPayee.transfer');

  const run = async (kind: 'transfer' | 'not' | 'peers', action: () => Promise<boolean>) => {
    setWorking(kind);
    try {
      await action();
    } finally {
      setWorking(null);
    }
  };

  const dates =
    group.first_date === group.last_date
      ? formatDateShort(group.first_date)
      : t('transferPayee.dates', { from: formatDateShort(group.first_date), to: formatDateShort(group.last_date) });

  return (
    <View style={styles.card}>
      <View style={styles.head}>
        <View style={styles.headMain}>
          <Text style={styles.payee} numberOfLines={1}>
            {group.label}
          </Text>
          <Text style={styles.meta} numberOfLines={1}>
            {t('transferPayee.rows', { count })} · {formatMoney(milliToCents(group.total))} · {dates}
          </Text>
          {group.payees.length > 1 ? (
            <Text style={styles.payees} numberOfLines={1}>
              {group.payees.map((p) => p.payee_name).join(' · ')}
            </Text>
          ) : null}
        </View>
        <Text style={styles.match}>{t('transferPayee.matchSummary', { matched: group.matched, total: count })}</Text>
      </View>

      {suggested && suggested.id !== accountId ? (
        <Text style={styles.suggested}>{t('transferPayee.suggested', { account: suggested.name })}</Text>
      ) : null}

      <View style={styles.withRow}>
        <Text style={styles.label}>{t('transferPayee.with')}</Text>
        <View style={styles.picker}>
          <AccountDropdown
            accounts={targets}
            currentAccountId={accountId}
            onPick={(id) => {
              setPickedAccountId(id);
              setCreateOtherSide(false);
            }}
            placeholder={t('transferPayee.noAccount')}
            accessibilityLabel={t('transferPayee.accountLabel')}
          />
        </View>
        {accountId ? (
          <Pressable
            onPress={() => {
              setPickedAccountId(null);
              setCreateOtherSide(false);
            }}
            accessibilityRole="button">
            <Text style={styles.link}>{t('transferPayee.noAccount')}</Text>
          </Pressable>
        ) : null}
      </View>

      <View style={styles.actions}>
        <IndigoButton
          label={actionLabel}
          onPress={() => void run('transfer', () => onTransfer(accountId))}
          disabled={locked || (needsAccount && !account)}
        />
        <GhostButton
          label={t('transferPayee.notTransfer')}
          onPress={() => void run('not', () => onNotTransfer(accountId))}
          disabled={locked}
        />
        <Pressable onPress={() => setShowRows((v) => !v)} accessibilityRole="button">
          <Text style={styles.link}>
            {showRows ? t('transferPayee.hideRows') : t('transferPayee.showRows', { count })}
          </Text>
        </Pressable>
      </View>

      {needsAccount && !account ? (
        <Text style={styles.hint}>{t('transferPayee.accountRequired')}</Text>
      ) : null}

      {unmatched > 0 && account ? (
        <View style={styles.create}>
          <Text style={styles.createTitle}>{t('transferPayee.createTitle')}</Text>
          <View style={styles.createRow}>
            <SelectionCheckbox
              checked={createOtherSide}
              onToggle={() => setCreateOtherSide((v) => !v)}
              label={t('transferPayee.createHint', { count: unmatched, account: account.name })}
            />
            <Text style={styles.createHint}>{t('transferPayee.createHint', { count: unmatched, account: account.name })}</Text>
          </View>
          <GhostButton
            label={t('transferPayee.createPeers', { count: unmatched, account: account.name })}
            onPress={() => void run('peers', () => onCreatePeers(account.id, account.name))}
            disabled={locked || !createOtherSide}
          />
        </View>
      ) : null}

      {showRows ? (
        <View style={styles.rows}>
          {group.rows.map((row) => {
            const state = row.matched ? 'matched' : row.candidate_count > 0 ? 'ambiguous' : 'unmatched';
            return (
              <View key={row.transaction_id} style={styles.row}>
                <Text style={styles.rowDate}>{formatDateShort(row.date)}</Text>
                <Text style={styles.rowAccount} numberOfLines={1}>
                  {row.account_name}
                </Text>
                <Text style={styles.rowAmount}>{formatMoney(milliToCents(row.amount))}</Text>
                <Text
                  style={[
                    styles.rowState,
                    state === 'matched' ? styles.stateMatched : state === 'ambiguous' ? styles.stateAmbiguous : styles.stateUnmatched,
                  ]}>
                  {rowMatchLabel(row)}
                </Text>
                {row.metadata ? (
                  <Pressable
                    onPress={() => setViewed(row)}
                    hitSlop={6}
                    accessibilityRole="button"
                    accessibilityLabel={t('transferPayee.metadataA11y', { payee: row.payee_name })}>
                    <Ionicons name="information-circle-outline" size={16} color={colors.muted} />
                  </Pressable>
                ) : null}
              </View>
            );
          })}
        </View>
      ) : null}

      <MetadataModal metadata={viewed?.metadata ?? null} onClose={() => setViewed(null)} />
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: colors.card,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.card10,
    padding: 12,
    gap: 8,
  },
  head: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'baseline', gap: 8 },
  headMain: { flexBasis: 200, flexGrow: 1, minWidth: 0 },
  payee: { color: colors.text, fontWeight: '700', fontSize: 14 },
  meta: { color: colors.muted, fontSize: 12, marginTop: 2 },
  payees: { color: colors.faint, fontSize: 11, marginTop: 2 },
  match: { color: colors.muted, fontSize: 11 },
  suggested: { color: colors.blue, fontSize: 11 },
  withRow: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8 },
  label: { color: colors.muted, fontSize: 12 },
  picker: { flexBasis: 180, flexGrow: 1, minWidth: 0 },
  actions: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8 },
  link: { color: colors.indigo, fontSize: 12, fontWeight: '600' },
  hint: { color: colors.muted, fontSize: 12 },
  create: {
    gap: 6,
    padding: 10,
    borderRadius: radius.sm,
    borderWidth: 1,
    borderColor: colors.border2,
  },
  createTitle: { color: colors.faint, fontSize: 10, fontWeight: '700', letterSpacing: 0.7 },
  createRow: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  createHint: { color: colors.text, fontSize: 12, flex: 1, minWidth: 0 },
  rows: { borderTopWidth: 1, borderTopColor: colors.border2, paddingTop: 4 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 5 },
  rowDate: { color: colors.muted, fontSize: 12, minWidth: 64 },
  rowAccount: { color: colors.muted, fontSize: 12, flex: 1, minWidth: 0 },
  rowAmount: { color: colors.text, fontSize: 12, fontWeight: '600' },
  rowState: { fontSize: 11, fontWeight: '600' },
  stateMatched: { color: colors.green },
  stateAmbiguous: { color: colors.yellowPillFg },
  stateUnmatched: { color: colors.faint },
});
