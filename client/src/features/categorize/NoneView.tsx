/**
 * The None tab: the rows with no categorization suggestion (none at all, or
 * none above the threshold), each filed by hand. The page holds one read of
 * the queue while the count covers all of it, so a long group offers "Show
 * all", which reads the rest page by page.
 */

import { StyleSheet, Text, View } from 'react-native';

import type { CategorizeQueueRow, CategorizeSuggestion } from '@/budget/data/api';
import { GhostButton } from '@/ui/bits';
import { colors } from '@/ui/theme';

import { EmptyNote, SectionHead } from './CategorizeBits';
import { t } from './i18n';
import { NonePayeeCard } from './NonePayeeCard';
import { noneCount, type NonePayeeGroup } from './nonePayees.logic';
import { thresholdPercent, type PickedCategory } from './page.logic';
import type { QueueSelection } from './QueueRowView';

export function NoneView({
  budgetId,
  groups,
  count,
  threshold,
  idle,
  onFileRow,
  onPickCategory,
  onSetCategory,
  onShowAll,
  loadingAll,
  emptyNote,
  selection,
}: {
  budgetId: string | null;
  /** The groups of rows the page holds, without the ones already answered. */
  groups: readonly NonePayeeGroup[];
  /** Whole-queue size of the group. */
  count: number;
  threshold: number;
  idle: boolean;
  onFileRow: (row: CategorizeQueueRow, suggestion: CategorizeSuggestion) => void;
  onPickCategory: (row: CategorizeQueueRow, category: PickedCategory) => void;
  onSetCategory: (payeeId: string, payeeName: string, category: PickedCategory) => Promise<boolean>;
  /** Read the rest of the queue: the page holds one read, the count holds all of it. */
  onShowAll: () => void;
  loadingAll: boolean;
  /** What the tab says when the group is empty. */
  emptyNote: string;
  /** Multi-select of the loaded rows (each expanded row's checkbox feeds the selection bar). */
  selection: QueueSelection;
}) {
  if (count === 0) return <EmptyNote text={emptyNote} />;
  const shown = noneCount(groups).transactions;
  const partial = shown < count;
  const showAllButton = (
    <GhostButton
      label={loadingAll ? t('noSuggestion.showAllLoading') : t('noSuggestion.showAll')}
      onPress={onShowAll}
      disabled={!idle || loadingAll}
    />
  );
  return (
    <View style={styles.wrap}>
      <SectionHead
        title={t('noSuggestion.title')}
        hint={t('noSuggestion.hint', { count, percent: thresholdPercent(threshold) })}
        hintLines={2}
      />
      {partial ? (
        <View style={styles.truncated}>
          <Text style={styles.truncatedText}>
            {t('none.partialLine', { shown, count })}
          </Text>
          {showAllButton}
        </View>
      ) : null}
      {groups.map((group) => (
        <NonePayeeCard
          key={group.key}
          budgetId={budgetId}
          group={group}
          partial={partial}
          idle={idle}
          onFileRow={onFileRow}
          onPickCategory={onPickCategory}
          onSetCategory={onSetCategory}
          selection={selection}
        />
      ))}
      {partial ? <View style={styles.showAllBottom}>{showAllButton}</View> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { gap: 8 },
  truncated: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    padding: 12,
  },
  truncatedText: { color: colors.faint, fontSize: 11, flexShrink: 1, flexBasis: 240 },
  showAllBottom: { alignItems: 'center', paddingVertical: 4 },
});
