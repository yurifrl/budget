/** The account step on the phone: one large row per open account, one tap to choose. */

import { Ionicons } from '@expo/vector-icons';
import { useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';

import { milliToCents } from '@/budget/data/mapping';
import type { AccountRow } from '@/budget/data/rows';
import { accountTypeLabel } from '@/features/banks';
import { TagPill } from '@/ui/bits';
import { useMoneyFormat } from '@/ui/moneyFormat';
import { colors } from '@/ui/theme';
import type { ImportAccount } from '../flow/importAccount.logic';
import { t } from '../i18n';
import { accountChoices } from './mobileImport.logic';
import { styles as shared } from './styles';

export function AccountList({
  accounts,
  selected,
  locked,
  onPick,
}: {
  accounts: AccountRow[] | undefined;
  selected: ImportAccount | null;
  locked: boolean;
  onPick: (accountId: string) => void;
}) {
  const [showAll, setShowAll] = useState(false);
  // The suggestion leads the list, and keeps leading it once another is picked.
  const [leadId, setLeadId] = useState<string | null>(null);
  if (selected && (selected.suggested || leadId === null) && leadId !== selected.id) setLeadId(selected.id);

  const { rows, hidden } = accountChoices(accounts ?? [], { leadId, selectedId: selected?.id ?? null, showAll });
  return (
    <View style={{ gap: 6 }}>
      <View style={shared.sectionHead}>
        <Text style={shared.sectionTitle}>{t('account.into')}</Text>
      </View>
      <View style={[shared.card, styles.list, locked && shared.locked]} accessibilityRole="radiogroup">
        {!accounts ? <ActivityIndicator color={colors.muted} style={styles.loading} /> : null}
        {accounts && rows.length === 0 ? <Text style={[shared.sub, styles.empty]}>{t('account.none')}</Text> : null}
        {rows.map((a, i) => (
          <AccountChoice
            key={a.id}
            account={a}
            first={i === 0}
            selected={a.id === selected?.id}
            locked={locked}
            suggested={a.id === selected?.id && selected.suggested}
            onPress={() => onPick(a.id)}
          />
        ))}
        {hidden > 0 ? (
          <Pressable onPress={() => setShowAll(true)} accessibilityRole="button" style={[styles.row, styles.divided, styles.more]}>
            <Text style={shared.link}>{t('account.showAll', { count: rows.length + hidden })}</Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}

function AccountChoice({
  account,
  first,
  selected,
  locked,
  suggested,
  onPress,
}: {
  account: AccountRow;
  first: boolean;
  selected: boolean;
  locked: boolean;
  suggested: boolean;
  onPress: () => void;
}) {
  const { formatMoney } = useMoneyFormat();
  return (
    <Pressable
      onPress={onPress}
      disabled={locked}
      accessibilityRole="radio"
      aria-checked={selected}
      style={({ pressed }) => [styles.row, !first && styles.divided, selected && styles.rowOn, pressed && { backgroundColor: colors.hover }]}>
      <Ionicons
        name={selected ? 'checkmark-circle' : 'ellipse-outline'}
        size={24}
        color={selected ? colors.indigo2 : colors.faint}
      />
      <View style={{ flex: 1, gap: 2 }}>
        <View style={styles.nameLine}>
          <Text style={[shared.title, { flexShrink: 1 }]} numberOfLines={1}>
            {account.name}
          </Text>
          {suggested ? <TagPill tone="green" label={t('account.suggested')} /> : null}
        </View>
        <Text style={shared.sub}>{accountTypeLabel(account.type)}</Text>
      </View>
      <Text style={styles.balance}>{formatMoney(milliToCents(account.cleared_balance + account.uncleared_balance))}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  list: { overflow: 'hidden' },
  loading: { padding: 18 },
  empty: { padding: 16, lineHeight: 19 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12, minHeight: 62, paddingHorizontal: 14, paddingVertical: 10 },
  rowOn: { backgroundColor: colors.indigoSoft },
  divided: { borderTopWidth: 1, borderTopColor: colors.border },
  more: { justifyContent: 'center', minHeight: 48 },
  nameLine: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  balance: { color: colors.muted, fontSize: 14, fontVariant: ['tabular-nums'] },
});
