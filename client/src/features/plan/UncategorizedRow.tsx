/**
 * The Plan page's automatic first row (YNAB parity §3, budget-vzyx): this
 * month's spending that has no category yet, drawn above every group. The name
 * is the one part that opens Categorize, where the money gets a category; the
 * count beside it says how many transactions the row covers; pressing anywhere
 * else on the row opens its detail (the plan's inspector on desktop, the
 * detail sheet on a phone), where the money is broken down and its consequence
 * spelled out.
 * Nobody budgets to it — it is not a category — so ASSIGNED is a dash, and it
 * leaves the page when the month has no uncategorized transaction.
 */
import { Pressable, Text, View } from 'react-native';

import type { UncategorizedFacts } from '@/domain/uncategorized';
import { UNCATEGORIZED_ID } from '@/domain/zeroSum';
import { useAppDispatch } from '@/state/hooks';
import { selectCategory } from '@/state/ui';
import { useMoneyFormat } from '@/ui/moneyFormat';
import { colors } from '@/ui/theme';

import { PlanTotalsCells } from './PlanRowCells';
import { t } from './i18n';
import { styles } from './styles';
import type { PlanGrid } from './types';

export function UncategorizedRow({
  grid,
  facts,
  onOpen,
}: {
  grid: PlanGrid;
  facts: UncategorizedFacts;
  /** Opens the Categorize page, where this month's spending gets a category. */
  onOpen: () => void;
}) {
  const { formatMoney } = useMoneyFormat();
  const dispatch = useAppDispatch();
  const isSelected = grid.selectedId === UNCATEGORIZED_ID;

  /** The row opens its detail; the name opens Categorize. A phone has no
   * inspector, so its detail is the sheet — the numpad has nothing to assign. */
  const onRowPress = () => {
    if (grid.shell.isPhone) {
      grid.overlays.setMobileDetailId(UNCATEGORIZED_ID);
      return;
    }
    dispatch(selectCategory(isSelected ? null : UNCATEGORIZED_ID));
  };

  return (
    <Pressable
      style={[styles.trow, styles.totalsRow, isSelected && styles.trowSelected]}
      onPress={onRowPress}
      accessibilityRole="button"
      accessibilityLabel={t('uncategorized.select')}>
      {/* The name cell is the grid's own: name (+ count, desktop) on the first
          line, the count as the muted second line on a phone, where the grid is
          too narrow for it beside the name — the same shape a category row's
          funding hint takes. */}
      <View style={styles.rowName}>
        <View style={styles.catNameRow}>
          <Pressable
            onPress={(e) => {
              e.stopPropagation();
              onOpen();
            }}
            accessibilityRole="link"
            accessibilityLabel={t('uncategorized.open')}>
            <Text style={[styles.catName, styles.uncategorizedName]} numberOfLines={1}>
              {t('uncategorized.name')}
            </Text>
          </Pressable>
          {grid.shell.isPhone ? null : (
            <Text style={styles.uncategorizedCount} numberOfLines={1}>
              {t('uncategorized.count', { count: facts.count })}
            </Text>
          )}
        </View>
        {grid.shell.isPhone ? (
          <Text style={[styles.catHint, { color: colors.muted }]} numberOfLines={1}>
            {t('uncategorized.count', { count: facts.count })}
          </Text>
        ) : null}
      </View>
      <PlanTotalsCells
        grid={grid}
        textStyle={styles.numText}
        assigned={'\u2014'}
        activity={formatMoney(facts.activity)}
        availablePill={{ state: facts.pill, cents: facts.available }}
      />
    </Pressable>
  );
}
