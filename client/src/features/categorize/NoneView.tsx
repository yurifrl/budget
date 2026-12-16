/**
 * The None tab: the rows with no categorization suggestion (none at all, or
 * none above the threshold), each filed by hand. The page holds one read of
 * the queue while the count covers all of it, so a long group offers "Show
 * all", which reads the rest page by page.
 */

import { StyleSheet, Text, View } from 'react-native';

import type { CategorizeQueueRow, CategorizeSuggestion } from '@/budget/data/api';
import { GhostButton } from '@/ui/bits';
import { colors, radius } from '@/ui/theme';

import { EmptyNote, SectionHead } from './CategorizeBits';
import { t } from './i18n';
import { thresholdPercent, type PickedCategory } from './page.logic';
import { QueueRowView, SelectAllHead, type QueueSelection } from './QueueRowView';

export function NoneView({
  budgetId,
  rows,
  count,
  threshold,
  idle,
  onFileRow,
  onPickCategory,
  onShowAll,
  loadingAll,
  emptyNote,
  selection,
}: {
  budgetId: string | null;
  /** The group's rows the page holds, without the ones already answered. */
  rows: readonly CategorizeQueueRow[];
  /** Whole-queue size of the group. */
  count: number;
  threshold: number;
  idle: boolean;
  onFileRow: (row: CategorizeQueueRow, suggestion: CategorizeSuggestion) => void;
  onPickCategory: (row: CategorizeQueueRow, category: PickedCategory) => void;
  /** Read the rest of the queue: the page holds one read, the count holds all of it. */
  onShowAll: () => void;
  loadingAll: boolean;
  /** What the tab says when the group is empty. */
  emptyNote: string;
  /** Multi-select of the rows shown (the head checkbox selects the loaded rows). */
  selection: QueueSelection;
}) {
  if (count === 0) return <EmptyNote text={emptyNote} />;
  return (
    <View style={styles.wrap}>
      <SectionHead
        title={t('noSuggestion.title')}
        hint={t('noSuggestion.hint', { count, percent: thresholdPercent(threshold) })}
        hintLines={2}
      />
      <View style={styles.card}>
        <SelectAllHead count={rows.length} selection={selection} />
        {rows.map((row) => (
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
        {rows.length < count ? (
          <View style={styles.truncated}>
            <Text style={styles.truncatedText}>
              {t('noSuggestion.truncated', { shown: rows.length, count })}
            </Text>
            <GhostButton
              label={loadingAll ? t('noSuggestion.showAllLoading') : t('noSuggestion.showAll')}
              onPress={onShowAll}
              disabled={!idle || loadingAll}
            />
          </View>
        ) : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { gap: 8 },
  card: {
    backgroundColor: colors.card,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.sm,
    overflow: 'hidden',
  },
  truncated: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    padding: 12,
  },
  truncatedText: { color: colors.faint, fontSize: 11, flexShrink: 1, flexBasis: 240 },
});
