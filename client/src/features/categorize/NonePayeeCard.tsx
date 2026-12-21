/**
 * One card on the None tab (budget-2ddn): a payee and its waiting rows with
 * no suggestion. It shows the row count, signed total and date range, offers
 * the standing category answer for the payee (a category picker, only when
 * the rows name a payee), and expands to the existing rows, each still filed
 * by itself through its own picker.
 */

import { useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';

import type { CategorizeQueueRow, CategorizeSuggestion } from '@/budget/data/api';
import { milliToCents } from '@/budget/data/mapping';
import { GhostButton } from '@/ui/bits';
import { useMoneyFormat } from '@/ui/moneyFormat';
import { colors, radius } from '@/ui/theme';

import { CategoryPicker } from './CategorizeBits';
import { t } from './i18n';
import type { NonePayeeGroup } from './nonePayees.logic';
import type { PickedCategory } from './page.logic';
import { QueueRowView, type QueueSelection } from './QueueRowView';

export function NonePayeeCard({
  budgetId,
  group,
  partial,
  idle,
  onFileRow,
  onPickCategory,
  onSetCategory,
  selection,
}: {
  budgetId: string | null;
  group: NonePayeeGroup;
  /** Only part of the queue is loaded: the card's row count is loaded rows only. */
  partial: boolean;
  /** The page is idle (an accept or reload is not in flight). */
  idle: boolean;
  onFileRow: (row: CategorizeQueueRow, suggestion: CategorizeSuggestion) => void;
  onPickCategory: (row: CategorizeQueueRow, category: PickedCategory) => void;
  onSetCategory: (payeeId: string, payeeName: string, category: PickedCategory) => Promise<boolean>;
  selection: QueueSelection;
}) {
  const { formatMoney, formatDateShort } = useMoneyFormat();
  const [expanded, setExpanded] = useState(false);
  const [busy, setBusy] = useState(false);

  const label = group.payeeId === null || !group.payee ? t('none.noPayee') : group.payee;
  const count = group.rows.length;
  const rowsLabel = partial
    ? t('none.rowsLoaded', { count })
    : t('transferPayee.rows', { count });
  const dates =
    group.from === group.to
      ? formatDateShort(group.from)
      : t('transferPayee.dates', { from: formatDateShort(group.from), to: formatDateShort(group.to) });
  const meta = `${rowsLabel} · ${formatMoney(milliToCents(group.total))} · ${dates}`;

  const pickCategory = async (category: PickedCategory) => {
    if (group.payeeId === null) return;
    setBusy(true);
    try {
      await onSetCategory(group.payeeId, label, category);
    } finally {
      setBusy(false);
    }
  };

  return (
    <View style={styles.card}>
      <View style={styles.head}>
        <Text style={styles.payee} numberOfLines={1}>
          {label}
        </Text>
        <Text style={styles.meta} numberOfLines={1}>
          {meta}
        </Text>
      </View>
      {group.payeeId !== null ? (
        <View style={styles.answer}>
          <Text style={styles.answerLabel}>{t('none.categoryLabel', { payee: label })}</Text>
          <CategoryPicker
            budgetId={budgetId}
            disabled={!idle || busy}
            label={t('none.categoryLabel', { payee: label })}
            placeholder={t('none.categoryPlaceholder')}
            onPick={(category) => void pickCategory(category)}
            style={styles.picker}
          />
          <Text style={styles.answerNote}>{t('none.appliesAll')}</Text>
        </View>
      ) : null}
      <View style={styles.actions}>
        <GhostButton
          label={expanded ? t('none.hideRows') : t('none.showRows', { count })}
          onPress={() => setExpanded((v) => !v)}
          disabled={count === 0}
        />
      </View>
      {expanded ? (
        <View>
          {group.rows.map((row) => (
            <QueueRowView
              key={row.transaction_id}
              row={row}
              budgetId={budgetId}
              disabled={!idle}
              showState
              selection={selection}
              onFileSuggestion={(suggestion) => onFileRow(row, suggestion)}
              onPickCategory={(category) => onPickCategory(row, category)}
            />
          ))}
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: colors.card,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.sm,
    overflow: 'hidden',
  },
  head: { paddingHorizontal: 12, paddingVertical: 10, gap: 2 },
  payee: { color: colors.text, fontSize: 14, fontWeight: '700' },
  meta: { color: colors.muted, fontSize: 12 },
  answer: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 12,
    paddingBottom: 10,
  },
  answerLabel: { color: colors.muted, fontSize: 12 },
  answerNote: { color: colors.muted, fontSize: 11, flexBasis: '100%' },
  picker: { minWidth: 180, flexGrow: 1, maxWidth: 340 },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, paddingHorizontal: 12, paddingBottom: 10 },
});
