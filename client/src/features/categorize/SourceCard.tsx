/**
 * One source on the Transfers tab (budget-dldp): the rows of one account and
 * direction with the same bank text, which the bank calls a transfer to
 * yourself but which have no matching row in another account. The card asks
 * one question for all of them: "Transfer with: <account>" and Assign (every
 * row linked, the rule remembered, one Undo), or Not transfers. The rows can
 * be shown, and any of them left out first.
 */

import { Pressable, StyleSheet, Text, View } from 'react-native';

import { milliToCents } from '@/budget/data/mapping';
import type { TransfersState } from '@/features/transfers';
import { GhostButton, IndigoButton } from '@/ui/bits';
import { useMoneyFormat } from '@/ui/moneyFormat';
import { SelectionCheckbox } from '@/ui/SelectionCheckbox';
import { colors, radius } from '@/ui/theme';

import { t } from './i18n';
import type { TransferSourceView } from './transferSources.logic';
import { useSourceCard } from './useSourceCard';

export function SourceCard({
  source,
  targets,
  initial,
  actions,
}: {
  source: TransferSourceView;
  /** The accounts it can be assigned to, in the budget's order. */
  targets: readonly { id: string; name: string }[];
  initial: string | null;
  actions: Pick<TransfersState, 'assign' | 'dismiss'>;
}) {
  const card = useSourceCard({ source, targets, initial, actions });
  const { formatMoney, formatDate } = useMoneyFormat();
  const count = source.rows.length;
  // With the year: a source can span several.
  const dates =
    source.firstDate === source.lastDate
      ? formatDate(source.lastDate)
      : t('source.dates', { from: formatDate(source.firstDate), to: formatDate(source.lastDate) });
  const accountName = targets.find((a) => a.id === card.target)?.name ?? null;
  const leftOut = count - card.rows.length;

  return (
    <View style={styles.card}>
      <View style={styles.head}>
        <View style={styles.title}>
          <Text style={styles.text} numberOfLines={2}>
            {source.text === '' ? t('row.unnamed') : source.text}
          </Text>
          <Text style={styles.meta} numberOfLines={2}>
            {[source.accountName, source.direction === 'in' ? t('source.in') : t('source.out'), t('source.rows', { count }), dates].join(' · ')}
          </Text>
        </View>
        <Text style={styles.total}>{formatMoney(source.total)}</Text>
      </View>

      <View style={styles.body}>
        <View style={styles.targets} accessibilityRole="radiogroup" accessibilityLabel={t('source.with')}>
          <Text style={styles.label}>{t('source.with')}</Text>
          {targets.map((a) => {
            const on = a.id === card.target;
            return (
              <Pressable
                key={a.id}
                onPress={() => card.pick(a.id)}
                accessibilityRole="radio"
                accessibilityState={{ selected: on, checked: on }}
                aria-checked={on}
                accessibilityLabel={t('source.targetA11y', { account: a.name })}
                style={[styles.target, on && styles.targetOn]}>
                <Text style={[styles.targetText, on && styles.targetTextOn]}>{a.name}</Text>
              </Pressable>
            );
          })}
        </View>

        <Text style={styles.note}>
          {source.rule
            ? t('source.rule', { text: source.rule.text, account: accountName ?? t('source.theAccount') })
            : t('source.ruleNone')}
        </Text>

        <View style={styles.actions}>
          <IndigoButton
            label={leftOut > 0 ? t('source.assignSome', { count: card.rows.length }) : t('source.assign')}
            onPress={() => void card.assign()}
            disabled={!card.canAssign}
          />
          <GhostButton label={t('source.dismiss')} onPress={() => void card.dismiss()} disabled={card.busy || card.rows.length === 0} />
          <Pressable onPress={card.toggleExpanded} accessibilityRole="button" accessibilityState={{ expanded: card.expanded }} style={styles.toggle}>
            <Text style={styles.toggleText}>
              {card.expanded ? t('source.hideRows') : t('source.showRows', { count })}
              {leftOut > 0 ? ` · ${t('source.leftOut', { count: leftOut })}` : ''}
            </Text>
          </Pressable>
        </View>
        {card.target === null ? <Text style={styles.hint}>{t('source.pickFirst')}</Text> : null}
      </View>

      {card.expanded
        ? source.rows.map((row) => {
            const included = !card.leftOut.has(row.transaction_id);
            const payee = row.payee_name?.trim() || t('row.unnamed');
            const date = formatDate(row.date);
            return (
              <View key={row.transaction_id} style={[styles.row, !included && styles.rowOut]}>
                <SelectionCheckbox
                  marginRight={0}
                  checked={included}
                  onToggle={() => card.toggleRow(row.transaction_id)}
                  label={t('source.keepRow', { payee, date })}
                />
                <Text style={styles.rowDate}>{date}</Text>
                <Text style={styles.rowPayee} numberOfLines={1}>
                  {payee}
                </Text>
                <Text style={styles.rowAmount}>{formatMoney(Math.abs(milliToCents(row.amount)))}</Text>
              </View>
            );
          })
        : null}
    </View>
  );
}

const styles = StyleSheet.create({
  card: { backgroundColor: colors.card, borderWidth: 1, borderColor: colors.border, borderRadius: radius.sm, overflow: 'hidden' },
  head: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 8,
    paddingVertical: 8,
    paddingHorizontal: 12,
    backgroundColor: colors.bg2,
  },
  title: { flexBasis: 220, flexGrow: 1, minWidth: 0 },
  text: { color: colors.text, fontSize: 13, fontWeight: '700' },
  meta: { color: colors.muted, fontSize: 11 },
  total: { color: colors.text, fontSize: 13, fontWeight: '600' },
  body: { paddingVertical: 10, paddingHorizontal: 12, gap: 8 },
  targets: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 6 },
  label: { color: colors.muted, fontSize: 12, marginRight: 2 },
  target: { borderWidth: 1, borderColor: colors.border, borderRadius: radius.pill, paddingVertical: 4, paddingHorizontal: 11 },
  targetOn: { borderColor: colors.blue, backgroundColor: colors.bluePillBg },
  targetText: { color: colors.muted, fontSize: 12, fontWeight: '600' },
  targetTextOn: { color: colors.blue },
  note: { color: colors.faint, fontSize: 11 },
  actions: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8 },
  toggle: { paddingVertical: 6, paddingHorizontal: 4 },
  toggleText: { color: colors.blue, fontSize: 12, fontWeight: '600' },
  hint: { color: colors.faint, fontSize: 11 },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingVertical: 6,
    paddingHorizontal: 12,
    borderTopWidth: 1,
    borderTopColor: colors.border2,
  },
  rowOut: { opacity: 0.45 },
  rowDate: { color: colors.muted, fontSize: 12, minWidth: 72 },
  rowPayee: { color: colors.text, fontSize: 12, flex: 1, minWidth: 0 },
  rowAmount: { color: colors.text, fontSize: 12, fontWeight: '600' },
});
