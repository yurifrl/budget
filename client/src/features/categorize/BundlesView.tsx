/**
 * The Bundles view (mock ev-2d6f08): the accept-all banner, one card per
 * bundle (opened one at a time) and the "show more bundles" fold. The rows
 * with no suggestion are the None tab's (`NoneView`).
 */

import { StyleSheet, Text, View } from 'react-native';

import type { CategorizeQueueRow, CategorizeSuggestion } from '@/budget/data/api';
import { GhostButton, IndigoButton } from '@/ui/bits';
import { colors, radius } from '@/ui/theme';

import { BundleCard } from './BundleCard';
import { SectionHead } from './CategorizeBits';
import { t } from './i18n';
import { thresholdPercent, type PickedCategory } from './page.logic';
import type { BundleView, ShownBundle } from './queue.logic';
import type { QueueSelection } from './QueueRowView';
import type { BundleExpansion } from './useBundleExpansion';

export function BundlesView({
  budgetId,
  view,
  threshold,
  idle,
  expansion,
  selection,
  onAcceptBundle,
  onPickBundleCategory,
  onAcceptAll,
  onFileRow,
  onPickCategory,
}: {
  budgetId: string | null;
  view: BundleView;
  threshold: number;
  idle: boolean;
  /** The open card, the fold and the open card's rows (the page owns them). */
  expansion: BundleExpansion;
  /** Multi-select of the open card's rows. */
  selection: QueueSelection;
  onAcceptBundle: (bundle: ShownBundle, rows: readonly CategorizeQueueRow[]) => void;
  onPickBundleCategory: (bundle: ShownBundle, category: PickedCategory) => void;
  onAcceptAll: () => void;
  onFileRow: (row: CategorizeQueueRow, suggestion: CategorizeSuggestion) => void;
  onPickCategory: (row: CategorizeQueueRow, category: PickedCategory) => void;
}) {
  const { cards, folded: hidden, showAll } = expansion;
  const hiddenTransactions = hidden.reduce((sum, bundle) => sum + bundle.count, 0);

  return (
    <View style={styles.wrap}>
      {view.acceptAllCount > 0 && cards.length > 0 ? (
        <View style={styles.banner}>
          <View style={styles.bannerText}>
            <Text style={styles.bannerTitle}>
              {t('bundles.acceptAllTitle', {
                count: view.acceptAllCount,
                bundles: view.all.length,
                percent: thresholdPercent(threshold),
              })}
            </Text>
            <Text style={styles.bannerBody}>{t('bundles.acceptAllBody')}</Text>
          </View>
          <IndigoButton
            label={t('bundles.acceptAll', { count: view.acceptAllCount })}
            onPress={onAcceptAll}
            disabled={!idle}
            style={styles.acceptAll}
          />
        </View>
      ) : null}

      {cards.length > 0 ? <SectionHead title={t('bundles.sectionTitle')} hint={t('bundles.sectionHint')} /> : null}

      <View style={styles.cards}>
        {cards.map((bundle) => (
          <BundleCard
            key={bundle.bundle_key}
            budgetId={budgetId}
            bundle={bundle}
            open={expansion.expanded === bundle.bundle_key ? expansion : null}
            onToggle={() => expansion.toggle(bundle.bundle_key)}
            disabled={!idle}
            selection={selection}
            onAccept={onAcceptBundle}
            onPickBundleCategory={onPickBundleCategory}
            onFileRow={onFileRow}
            onPickCategory={onPickCategory}
          />
        ))}
      </View>

      {view.hidden.length > 0 ? (
        <View style={styles.fold}>
          <GhostButton
            label={
              showAll
                ? t('bundles.showLess')
                : t('bundles.showMore', { count: hidden.length, transactions: hiddenTransactions })
            }
            onPress={expansion.toggleShowAll}
          />
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { gap: 14 },
  banner: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 14,
    backgroundColor: colors.greenPillBg,
    borderWidth: 1,
    borderColor: colors.rtaBorder,
    borderRadius: radius.sm,
    paddingVertical: 13,
    paddingHorizontal: 16,
  },
  bannerText: { flexGrow: 1, flexBasis: 320, gap: 2 },
  bannerTitle: { color: colors.greenPillFg, fontSize: 13, fontWeight: '700' },
  bannerBody: { color: colors.muted, fontSize: 11, lineHeight: 16 },
  acceptAll: { backgroundColor: colors.green, paddingVertical: 10, paddingHorizontal: 16 },
  cards: { gap: 8 },
  fold: { alignItems: 'stretch' },
});
