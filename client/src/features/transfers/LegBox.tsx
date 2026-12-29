/** One side of a proposed transfer (account, payee, amount, date), a radio when it is one of several to pick from. */
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { milliToCents } from '@/budget/data/mapping';
import { useMoneyFormat } from '@/ui/moneyFormat';
import { Glyph } from '@/ui/ReviewControls';
import { colors, radius } from '@/ui/theme';

import { t } from './i18n';
import type { TransferLeg } from './transfers.logic';

export function LegBox({ leg, selected, onPress }: { leg: TransferLeg; selected?: boolean; onPress?: () => void }) {
  const { formatMoney, formatDate } = useMoneyFormat();
  const cents = milliToCents(leg.amount);
  const body = (
    <>
      <Text style={legStyles.account} numberOfLines={2}>
        {leg.account_name}
      </Text>
      <Text style={legStyles.payee} numberOfLines={2}>
        {leg.payee_name}
      </Text>
      <Text style={legStyles.meta}>
        <Text style={cents < 0 ? legStyles.neg : legStyles.pos}>
          {cents < 0 ? '– ' : '+ '}
          {formatMoney(Math.abs(cents))}
        </Text>
        {` · ${formatDate(leg.date)}`}
      </Text>
    </>
  );
  if (!onPress) return <View style={legStyles.box}>{body}</View>;
  return (
    <Pressable
      onPress={onPress}
      role="radio"
      aria-checked={!!selected}
      accessibilityLabel={t('popover.candidate', {
        account: leg.account_name,
        payee: leg.payee_name ?? '',
        amount: formatMoney(Math.abs(cents)),
        date: formatDate(leg.date),
      })}
      style={[legStyles.box, legStyles.choice, selected && legStyles.choiceOn]}>
      <Glyph name={selected ? 'radiobox-marked' : 'radiobox-blank'} color={selected ? colors.blue : colors.muted} />
      <View style={legStyles.choiceBody}>{body}</View>
    </Pressable>
  );
}

export const legStyles = StyleSheet.create({
  pair: { flexDirection: 'row', alignItems: 'stretch', gap: 6 },
  arrow: { color: colors.blue, fontWeight: '800', alignSelf: 'center', width: 18, textAlign: 'center' },
  box: { flex: 1, borderWidth: 1, borderColor: colors.border, borderRadius: radius.sm, padding: 8, backgroundColor: colors.bg2, gap: 2 },
  boxEmpty: { justifyContent: 'center', borderStyle: 'dashed' },
  account: { color: colors.text, fontSize: 12, fontWeight: '700' },
  payee: { color: colors.text, fontSize: 12 },
  meta: { color: colors.muted, fontSize: 12 },
  neg: { color: colors.redFg, fontWeight: '600' },
  pos: { color: colors.greenPillFg, fontWeight: '600' },
  choice: { flexDirection: 'row', alignItems: 'center', gap: 8, flexGrow: 0, flexShrink: 0, flexBasis: 'auto' },
  choiceBody: { flex: 1, minWidth: 0, gap: 2 },
  choiceOn: { borderColor: colors.blue, backgroundColor: colors.blueSoft },
});
