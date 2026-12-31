/** One parsed transaction on the phone: tap the card to include or exclude it, the pencil to edit it. */

import { Ionicons } from '@expo/vector-icons';
import { memo } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { displaySystemName } from '@/domain/systemNames';
import { useMoneyFormat } from '@/ui/moneyFormat';
import { colors, radius } from '@/ui/theme';
import { t } from '../i18n';
import { duplicateReason, type ReviewRow } from '../flow/importFlow.logic';
import { styles as shared } from './styles';

export const ReviewCard = memo(function ReviewCard({
  item,
  locked,
  onToggle,
  onEdit,
}: {
  item: ReviewRow;
  locked: boolean;
  onToggle: (index: number, included: boolean) => void;
  onEdit: (index: number) => void;
}) {
  const { formatDate, formatMoney } = useMoneyFormat();
  const { index, row, status } = item;
  const duplicate = status !== 'new';
  const payee = duplicate ? row.originalPayee || row.payee : item.payee;
  const isOutflow = row.outflowCents > 0;
  const name = payee ? displaySystemName(payee) : t('row.noPayee');
  const details = [formatDate(row.date), row.memo].filter(Boolean).join(' · ');
  const content = (
    <>
      <View style={styles.text}>
        <Text style={styles.payee} numberOfLines={2}>{name}</Text>
        {row.originalPayee && row.originalPayee !== payee ? (
          <Text style={styles.original} numberOfLines={1}>
            {t('row.original', { text: row.originalPayee })}
          </Text>
        ) : null}
        <Text style={shared.sub} numberOfLines={1}>{details}</Text>
        {duplicate ? <Text style={styles.reason}>{duplicateReason(status)}</Text> : null}
      </View>
      <Text style={[shared.amount, isOutflow ? shared.outflow : shared.inflow]}>
        {isOutflow ? '−' : '+'}
        {formatMoney(row.outflowCents || row.inflowCents)}
      </Text>
    </>
  );
  if (duplicate) {
    return (
      <View style={[shared.card, styles.card, styles.main]}>
        <Ionicons name="copy-outline" size={18} color={colors.muted} accessible={false} />
        {content}
      </View>
    );
  }
  return (
    <View style={[shared.card, styles.card, (locked || !row.included) && styles.off]}>
      <Pressable
        style={({ pressed }) => [styles.main, pressed && { backgroundColor: colors.hover }]}
        disabled={locked}
        onPress={() => onToggle(index, !row.included)}
        accessibilityRole="checkbox"
        aria-checked={row.included}>
        <View style={[styles.box, row.included && styles.boxOn]}>
          {row.included ? <Ionicons name="checkmark" size={15} color={colors.white} /> : null}
        </View>
        {content}
      </Pressable>
      <Pressable
        onPress={() => onEdit(index)}
        disabled={locked}
        accessibilityRole="button"
        accessibilityLabel={t('row.edit', { payee: name })}
        style={({ pressed }) => [styles.edit, pressed && { backgroundColor: colors.hover }]}>
        <Ionicons name="pencil" size={16} color={colors.muted} />
      </Pressable>
    </View>
  );
});

const styles = StyleSheet.create({
  card: { flexDirection: 'row', overflow: 'hidden', marginBottom: 8 },
  off: { opacity: 0.45 },
  main: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: 12, paddingLeft: 14, paddingRight: 8, paddingVertical: 11 },
  box: {
    width: 22,
    height: 22,
    borderRadius: 6,
    borderWidth: 1.5,
    borderColor: colors.muted,
    alignItems: 'center',
    justifyContent: 'center',
  },
  boxOn: { backgroundColor: colors.indigo, borderColor: colors.indigo },
  text: { flex: 1, gap: 2, minWidth: 0 },
  payee: { color: colors.text, fontSize: 15, fontWeight: '600' },
  reason: { color: colors.muted, fontSize: 12, fontWeight: '600' },
  original: { color: colors.faint, fontSize: 12 },
  edit: {
    width: 44,
    alignItems: 'center',
    justifyContent: 'center',
    borderLeftWidth: 1,
    borderLeftColor: colors.border,
    borderTopRightRadius: radius.r,
    borderBottomRightRadius: radius.r,
  },
});
