/**
 * One card on the Transfers tab (budget-8l4p, budget-zxip): a counterparty
 * group when the rows' bank data names one, else a payee with no counterparty.
 * It shows the rows, their total and date range, how many have a real match,
 * an icon per row with bank data (what it says, and a rule from it), and bulk actions, which are for the card's rows only unless
 * the card is a whole payee (`answersPayee`): "Transfer"
 * (or "Rows like these are transfers with <account>" for a counterparty
 * group, which also saves the rule), "Not a transfer", and the explicit,
 * default-off "Create the other side" for unmatched rows in the chosen account.
 */

import { Ionicons } from '@expo/vector-icons';
import { useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { milliToCents } from '@/budget/data/mapping';
import type { Account } from '@/domain/types';
import { GhostButton } from '@/ui/bits';
import { AccountDropdown } from '@/ui/dropdown/AccountDropdown';
import { bankSaid } from '@/ui/bankRecord';
import { useMoneyFormat } from '@/ui/moneyFormat';
import { SelectionCheckbox } from '@/ui/SelectionCheckbox';
import { Glyph, r, Action, BankMark } from '@/ui/ReviewControls';
import { colors, radius } from '@/ui/theme';

import { t } from './i18n';
import { MetadataModal } from './MetadataModal';
import {
  canSaveRule,
  groupDefaultAccount,
  cardRowLabel,
  isUnmatchedRow,
  namesOf,
  otherSidePlan,
  type TransferGroupRow,
  type TransferGroupView,
} from './transferPayees.logic';

export function TransferPayeeCard({
  budgetId,
  group,
  targets,
  busy,
  onTransfer,
  onNotTransfer,
  onCreatePeers,
  onShowBankData,
}: {
  budgetId: string;
  group: TransferGroupView;
  /** Open on-budget accounts the other side can be created in. */
  targets: Account[];
  busy: boolean;
  onTransfer: (accountId: string | null) => Promise<boolean>;
  onNotTransfer: (accountId: string | null) => Promise<boolean>;
  onCreatePeers: (accountId: string, accountName: string) => Promise<boolean>;
  /** Go to the pairs matched by what the bank sent. */
  onShowBankData: () => void;
}) {
  const fmt = useMoneyFormat();
  const { formatMoney, formatDateShort } = fmt;
  const defaultAccountId = groupDefaultAccount(group, targets);
  // Until the person picks an account themselves (including "no account"), the
  // picker follows the default, which can arrive or change on a refetch.
  const [pickedAccountId, setPickedAccountId] = useState<string | null | undefined>(undefined);
  const accountId = pickedAccountId === undefined ? defaultAccountId : pickedAccountId;
  const [showRows, setShowRows] = useState(group.rows.length <= 3);
  const [createOtherSide, setCreateOtherSide] = useState(false);
  const [working, setWorking] = useState<'transfer' | 'not' | 'peers' | null>(null);
  const [viewed, setViewed] = useState<TransferGroupRow | null>(null);

  const count = group.rows.length;
  const otherSide = otherSidePlan(group);
  const creatable = otherSide.create.length;
  const account = accountId ? (targets.find((a) => a.id === accountId) ?? null) : null;
  const suggested = group.suggested_account_id ? targets.find((a) => a.id === group.suggested_account_id) : null;
  const locked = busy || working !== null;
  const needsAccount = canSaveRule(group);
  const actionLabel =
    needsAccount && account
      ? t('transferPayee.metadataAction', { account: account.name })
      : t('transferPayee.transfer');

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
    <View style={[styles.card, showRows && { borderColor: colors.violetLine }]}>
      <View style={[styles.head, showRows && r.selected]}>
        <Glyph name="swap-horizontal" color={colors.violetLight} size={28} />
        <View style={styles.headMain}>
          <Text style={styles.payee} numberOfLines={2}>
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
        <Text style={[styles.match, group.matched < count && { color: colors.yellow }]}>
          {Math.round((100 * group.matched) / count)}% ·{' '}
          {t('transferPayee.matchSummary', { matched: group.matched, total: count })}
        </Text>
      </View>

      {group.sharedPayees.length > 0 ? <Text style={styles.suggested}>{t('transferPayee.onlyTheseRows', { payees: group.sharedPayees.join(', ') })}</Text>
      : group.counterparty === null && group.hasCounterparties ? <Text style={styles.suggested}>{t('transferPayee.onlyTheseRowsLeft', { payee: group.label })}</Text> : null}
      {group.in_doubt > 0 ? <Text style={styles.toCheck}>{t('transferPayee.inDoubt', { count: group.in_doubt })}</Text> : null}
      {group.to_check > 0 ? (
        <Text style={styles.toCheck}>
          {t('transferPayee.toCheck', { count: group.to_check })}
          {group.in_section > 0 ? (
            <>
              {' '}
              <Text style={styles.link} onPress={onShowBankData} accessibilityRole="link">
                {t('transferPayee.showBankData')}
              </Text>
            </>
          ) : null}
        </Text>
      ) : null}

      {suggested && suggested.id !== accountId ? (
        <Text style={styles.suggested}>{t('transferPayee.suggested', { account: suggested.name })}</Text>
      ) : null}

      <View style={r.wrap}>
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
              accessibilityRole="button"
            >
              <Text style={styles.link}>{t('transferPayee.noAccount')}</Text>
            </Pressable>
          ) : null}
        </View>

        <View style={styles.actions}>
          <Action
            active
            icon="swap-horizontal"
            label={actionLabel}
            onPress={() => void run('transfer', () => onTransfer(accountId))}
            disabled={locked || (needsAccount ? !account : !group.answersPayee && group.matched === 0)}
          />
          <Action
            icon="close"
            label={t('transferPayee.notTransfer')}
            onPress={() => void run('not', () => onNotTransfer(accountId))}
            disabled={locked}
          />
          <Action
            accent
            small
            icon={showRows ? 'chevron-up' : 'chevron-down'}
            onPress={() => setShowRows((v) => !v)}
            label={showRows ? t('transferPayee.hideRows') : t('transferPayee.showRows', { count })}
          />
        </View>
      </View>

      {needsAccount && !account ? <Text style={styles.hint}>{t('transferPayee.accountRequired')}</Text> : null}

      {creatable + otherSide.leftOut > 0 && account ? (
        <View style={styles.create}>
          <Text style={styles.createTitle}>{t('transferPayee.createTitle')}</Text>
          {otherSide.leftOut > 0 ? <Text style={styles.toCheck}>{t('transferPayee.createLeftOut', { count: otherSide.leftOut })}</Text> : null}
          {creatable > 0 ? (
            <>
              <View style={styles.createRow}>
                <SelectionCheckbox
                  checked={createOtherSide}
                  onToggle={() => setCreateOtherSide((v) => !v)}
                  label={t('transferPayee.createHint', { count: creatable, account: account.name })}
                />
                <Text style={styles.createHint}>
                  {t('transferPayee.createHint', { count: creatable, account: account.name })}
                </Text>
              </View>
              <GhostButton
                label={t('transferPayee.createPeers', { count: creatable, account: account.name })}
                onPress={() => void run('peers', () => onCreatePeers(account.id, account.name))}
                disabled={locked || !createOtherSide}
              />
            </>
          ) : null}
        </View>
      ) : null}

      {showRows ? (
        <View style={styles.rows}>
          {group.rows.map((row) => {
            const state = group.linked.has(row.transaction_id) && row.bank_data !== 'in_doubt' ? 'matched' : isUnmatchedRow(row) ? 'unmatched' : 'ambiguous';
            const tone = state === 'matched' ? styles.stateMatched : state === 'ambiguous' ? styles.stateAmbiguous : styles.stateUnmatched;
            // What the bank data says is a sentence: it goes under the account, where a phone has room for it.
            const said = bankSaid(row, fmt);
            const sentence = row.bank_data !== null || (isUnmatchedRow(row) && namesOf(row).length > 0);
            const note = <Text style={[styles.rowState, tone]}>{cardRowLabel(group, row)}</Text>;
            return (
              <View key={row.transaction_id} style={styles.row}>
                <BankMark name={row.account_name} />
                <View style={r.flex}>
                  <Text style={r.bold}>{row.account_name}</Text>
                  <Text style={styles.rowDate}>{formatDateShort(row.date)}</Text>
                  {sentence ? note : null}
                </View>
                <Text style={styles.rowAmount}>{formatMoney(milliToCents(row.amount))}</Text>
                {sentence ? null : note}
                {said.known.length + said.original.length > 0 ? (
                  <Pressable
                    onPress={() => setViewed(row)}
                    hitSlop={6}
                    accessibilityRole="button"
                    accessibilityLabel={t('transferPayee.metadataA11y', { payee: row.payee_name })}
                  >
                    <Ionicons name="information-circle-outline" size={16} color={colors.muted} />
                  </Pressable>
                ) : null}
              </View>
            );
          })}
        </View>
      ) : null}

      {viewed ? (
        <MetadataModal budgetId={budgetId} row={viewed} ownDocuments={group.ownDocuments} accountId={accountId} onClose={() => setViewed(null)} />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: colors.review,
    borderWidth: 1,
    borderColor: colors.reviewLine,
    borderRadius: radius.card10,
    padding: 15,
    gap: 15,
  },
  head: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    padding: 12,
    borderRadius: 8,
    backgroundColor: colors.card2,
    gap: 10,
  },
  headMain: { flexBasis: 200, flexGrow: 1, minWidth: 0 },
  payee: { color: colors.text, fontWeight: '800', fontSize: 18 },
  meta: { color: colors.muted, fontSize: 12, marginTop: 2 },
  payees: { color: colors.faint, fontSize: 11, marginTop: 2 },
  match: { color: colors.mint, fontWeight: '700', fontSize: 13 },
  suggested: { color: colors.blue, fontSize: 11 },
  withRow: { flexGrow: 1, flexBasis: 310, flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8 },
  label: { color: colors.muted, fontSize: 12 },
  picker: { flexBasis: 180, flexGrow: 1, minWidth: 0 },
  actions: { maxWidth: '100%', flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8 },
  link: { color: colors.violetLight, fontSize: 12, fontWeight: '600' },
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
  row: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 10, paddingVertical: 10 },
  rowDate: { color: colors.muted, fontSize: 12, minWidth: 64 },

  rowAmount: { color: colors.text, fontSize: 14, fontWeight: '600' },
  toCheck: { color: colors.yellowPillFg, fontSize: 12 },
  rowState: { fontSize: 11, fontWeight: '600' },
  stateMatched: { color: colors.green },
  stateAmbiguous: { color: colors.yellowPillFg },
  stateUnmatched: { color: colors.faint },
});
