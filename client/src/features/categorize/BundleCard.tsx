/**
 * One bundle card (mock ev-2d6f08): payee + count + date range + total +
 * the top suggestion as a category search with its confidence next to it, an
 * Accept button, and — when opened — its rows with per-row chips and category
 * search. Only the opened card fetches rows.
 */

import { StyleSheet, Text, View, Pressable } from 'react-native';

import { tCommon } from '@shared/i18n/common';

import type { CategorizeQueueRow, CategorizeSuggestion } from '@/budget/data/api';
import { milliToCents } from '@/budget/data/mapping';
import { GhostButton, IndigoButton } from '@/ui/bits';
import { useMoneyFormat } from '@/ui/moneyFormat';
import { colors, radius } from '@/ui/theme';

import { CategoryPicker, ConfidencePercent, PayeeDot } from './CategorizeBits';
import { t } from './i18n';
import type { PickedCategory } from './page.logic';
import { bundleDateRange, type ShownBundle } from './queue.logic';
import { QueueRowView, SelectAllHead, type QueueSelection } from './QueueRowView';
import type { BundleExpansion } from './useBundleExpansion';

export function BundleCard({
  budgetId,
  bundle,
  open,
  onToggle,
  disabled,
  selection,
  onAccept,
  onPickBundleCategory,
  onFileRow,
  onPickCategory,
}: {
  budgetId: string | null;
  bundle: ShownBundle;
  /** Set on the open card: its rows (paging state) and the ones drawn (not filed, not in the strip). */
  open: Pick<BundleExpansion, 'rows' | 'shownRows'> | null;
  onToggle: () => void;
  disabled?: boolean;
  /** Multi-select of the open card's rows. */
  selection: QueueSelection;
  onAccept: (bundle: ShownBundle, rows: readonly CategorizeQueueRow[]) => void;
  /** File every row of the bundle with one picked category (the header search). */
  onPickBundleCategory: (bundle: ShownBundle, category: PickedCategory) => void;
  onFileRow: (row: CategorizeQueueRow, suggestion: CategorizeSuggestion) => void;
  onPickCategory: (row: CategorizeQueueRow, category: PickedCategory) => void;
}) {
  const format = useMoneyFormat();
  const { formatMoney } = format;
  const expanded = open !== null;
  const range = bundleDateRange(bundle, format);
  const total = formatMoney(Math.abs(milliToCents(bundle.total)));
  return (
    <View style={[styles.card, expanded && styles.cardOpen]}>
      <View style={styles.head}>
        <Pressable
          onPress={onToggle}
          style={({ pressed }) => [styles.open, pressed && styles.pressed]}
          accessibilityRole="button"
          accessibilityLabel={
            expanded ? t('bundle.collapse', { payee: bundle.payee }) : t('bundle.expand', { payee: bundle.payee })
          }>
          <Text style={styles.chevron}>{expanded ? '▾' : '▸'}</Text>
          <PayeeDot name={bundle.payee} />
          <View style={styles.who}>
            <Text style={styles.payee} numberOfLines={1}>
              {bundle.payee}
            </Text>
            <Text style={styles.meta} numberOfLines={1}>
              {t('bundle.meta', { count: bundle.count, range })}
            </Text>
          </View>
        </Pressable>
        <View style={styles.trail}>
          <Text style={styles.total}>{total}</Text>
          <Text style={styles.arrow}>→</Text>
          <CategoryPicker
            budgetId={budgetId}
            onPick={(category) => onPickBundleCategory(bundle, category)}
            disabled={disabled}
            style={styles.headPicker}
            placeholder={bundle.suggestion.category_name}
            label={t('bundle.pickCategory', { payee: bundle.payee })}
          />
          <ConfidencePercent confidence={bundle.suggestion.confidence} />
          <IndigoButton
            label={t('bundle.accept')}
            onPress={() => onAccept(bundle, open?.rows.rows ?? [])}
            disabled={disabled}
            style={styles.accept}
          />
        </View>
      </View>

      {open ? (
        <View>
          {open.rows.loading ? <Text style={styles.note}>{t('bundle.rowsLoading')}</Text> : null}
          {open.rows.error ? (
            <View style={styles.failed}>
              <Text style={styles.failedText}>{t('bundle.rowsFailed')}</Text>
              <GhostButton label={tCommon('retry')} onPress={() => void open.rows.refetch()} />
            </View>
          ) : null}
          <SelectAllHead count={open.shownRows.length} selection={selection} />
          {open.shownRows.map((row) => (
            <QueueRowView
              key={row.transaction_id}
              row={row}
              budgetId={budgetId}
              disabled={disabled}
              maxChips={1}
              selection={selection}
              onFileSuggestion={(suggestion) => onFileRow(row, suggestion)}
              onPickCategory={(category) => onPickCategory(row, category)}
            />
          ))}
          {open.rows.hasMore && open.rows.rows.length > 0 ? (
            <View style={styles.more}>
              <GhostButton
                label={open.rows.loadingMore ? tCommon('loading') : t('bundle.loadMore')}
                onPress={open.rows.loadMore}
              />
            </View>
          ) : null}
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
  cardOpen: { borderColor: colors.indigo },
  head: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 10, paddingVertical: 9, paddingHorizontal: 12 },
  open: { flexDirection: 'row', alignItems: 'center', gap: 10, flexGrow: 1, flexBasis: 300, minWidth: 240, paddingVertical: 2 },
  pressed: { opacity: 0.85 },
  chevron: { color: colors.faint, fontSize: 14, width: 12 },
  who: { flex: 1, minWidth: 0 },
  payee: { color: colors.text, fontSize: 14, fontWeight: '700' },
  meta: { color: colors.faint, fontSize: 11, marginTop: 1 },
  trail: { flexDirection: 'row', alignItems: 'center', gap: 10, flexWrap: 'wrap' },
  total: { color: colors.text, fontSize: 14, fontWeight: '700', minWidth: 92, textAlign: 'right' },
  arrow: { color: colors.faint, fontSize: 14 },
  headPicker: { minWidth: 150, maxWidth: 240, flexGrow: 0 },
  accept: { backgroundColor: colors.green, paddingVertical: 7, paddingHorizontal: 13 },
  note: { color: colors.muted, fontSize: 12, padding: 12 },
  failed: { flexDirection: 'row', alignItems: 'center', gap: 10, padding: 12 },
  failedText: { color: colors.redFg, fontSize: 12, flex: 1 },
  more: { padding: 10, alignItems: 'center' },
});
