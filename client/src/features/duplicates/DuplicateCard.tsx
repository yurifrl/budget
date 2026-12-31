/** One possible duplicate (budget-ylp1): the row or transfer that is not from the bank next to the bank's, and the two answers. */
import { Fragment, type ReactNode } from 'react';
import { StyleSheet, Text, View } from 'react-native';

import { milliToCents } from '@/budget/data/mapping';
import { useBudgetShell } from '@/shell/context';
import { useMoneyFormat } from '@/ui/moneyFormat';
import { Action, BankMark, Glyph, r } from '@/ui/ReviewControls';
import { colors, radius } from '@/ui/theme';

import type { DuplicateCardView, DuplicateField } from './duplicates.logic';
import { t } from './i18n';

function Box({ icon, title, fields, children }: { icon: 'pencil-outline' | 'swap-horizontal' | 'bank-outline'; title: string; fields: DuplicateField[]; children?: ReactNode }) {
  return (
    <View style={styles.box}>
      <View style={styles.source}>
        <Glyph name={icon} color={colors.muted} size={16} />
        <Text style={styles.sourceText}>{title}</Text>
      </View>
      {fields.map((field, at) => (
        <View key={at}>
          <Text style={styles.label}>{field.label}</Text>
          <Text style={[styles.value, field.differs && styles.differs]}>{field.value}</Text>
        </View>
      ))}
      {children}
    </View>
  );
}

function Amount({ milli, signed }: { milli: number; signed: boolean }) {
  const { formatMoney } = useMoneyFormat();
  const money = formatMoney(Math.abs(milliToCents(milli)));
  if (!signed) return <Text style={styles.amount}>{money}</Text>;
  return (
    <Text style={[styles.amount, { color: milli < 0 ? colors.redFg : colors.greenPillFg }]}>
      {milli < 0 ? '– ' : '+ '}
      {money}
    </Text>
  );
}

export function DuplicateCard({ card, busy, onKeep, onDismiss }: { card: DuplicateCardView; busy: boolean; onKeep: () => void; onDismiss: () => void }) {
  const { isPhone } = useBudgetShell();
  const byHand = card.source === 'by_hand';
  return (
    <View style={[r.panel, styles.card, isPhone && styles.cardPhone]}>
      <View style={styles.head}>
        <View style={[styles.accounts, isPhone && styles.accountsPhone]}>
          {card.accounts.map((name, at) => (
            <Fragment key={at}>
              {at > 0 && !isPhone ? <Text style={styles.arrow}>→</Text> : null}
              <View style={styles.account}>
                {at > 0 && isPhone ? <Text style={styles.arrow}>→</Text> : null}
                <BankMark name={name} />
                <Text style={[r.sub, styles.name]}>{name}</Text>
              </View>
            </Fragment>
          ))}
        </View>
        <Amount milli={card.amount} signed={card.target.kind === 'row'} />
      </View>
      <View style={[styles.boxes, isPhone && styles.boxesPhone]}>
        <Box icon={byHand ? 'pencil-outline' : 'swap-horizontal'} title={t(byHand ? 'source.byHand' : 'source.byApp')} fields={card.own} />
        <Box icon="bank-outline" title={t('source.fromBank')} fields={card.bank}>
          <View style={styles.keep}>
            <Action active small icon="check" label={card.keepLabel} disabled={busy} onPress={onKeep} />
          </View>
        </Box>
      </View>
      <View style={isPhone ? styles.footPhone : styles.foot}>
        <View style={!isPhone && r.flex}>
          <Text style={r.note}>{card.keepEffect}</Text>
          {card.keepLosses.map((line) => (
            <Text key={line} style={[r.note, styles.loss]}>
              {line}
            </Text>
          ))}
        </View>
        <Action small icon="close" label={t('notSame')} disabled={busy} onPress={onDismiss} />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  card: { gap: 12 },
  cardPhone: { padding: 12 },
  head: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  accounts: { flex: 1, minWidth: 0, flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 10 },
  accountsPhone: { flexDirection: 'column', alignItems: 'stretch', gap: 4 },
  account: { flexDirection: 'row', alignItems: 'center', gap: 10, minWidth: 0, maxWidth: '100%' },
  name: { flexShrink: 1 },
  arrow: { color: colors.blue, fontWeight: '800' },
  amount: { color: colors.white, fontWeight: '800', fontSize: 16, fontVariant: ['tabular-nums'] },
  boxes: { flexDirection: 'row', alignItems: 'stretch', gap: 8 },
  boxesPhone: { gap: 6 },
  box: { flex: 1, minWidth: 0, gap: 9, padding: 11, borderWidth: 1, borderColor: colors.border2, borderRadius: radius.sm, backgroundColor: colors.bg2 },
  source: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  sourceText: { color: colors.muted, fontSize: 12, fontWeight: '700', flexShrink: 1 },
  label: { color: colors.muted, fontSize: 11, marginBottom: 1 },
  value: { color: colors.text, fontSize: 13 },
  differs: { color: colors.yellow, fontWeight: '600' },
  keep: { marginTop: 'auto' },
  loss: { color: colors.yellowPillFg },
  foot: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  footPhone: { gap: 8 },
});
