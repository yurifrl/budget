/**
 * The Plan page's automatic first row (YNAB parity §3, budget-vzyx): this
 * month's spending that has no category yet, above every group, and a link to
 * /categorize where that money gets one. Nobody budgets to it — it is not a
 * category — so its ASSIGNED cell is a dash, and it leaves the page when the
 * month has no uncategorized money (YNAB hides it the same way).
 */
import { Pressable, Text } from 'react-native';

import type { PlanMoneyRow } from '@/domain/planSections';
import { useMoneyFormat } from '@/ui/moneyFormat';

import { PlanTotalsCells } from './PlanRowCells';
import { t } from './i18n';
import { styles } from './styles';
import type { PlanGrid } from './types';

export function UncategorizedRow({
  grid,
  row,
  onOpen,
}: {
  grid: PlanGrid;
  row: PlanMoneyRow;
  /** Opens the Categorize page, where this month's spending gets a category. */
  onOpen: () => void;
}) {
  const { formatMoney } = useMoneyFormat();
  return (
    <Pressable
      style={[styles.trow, styles.totalsRow]}
      onPress={onOpen}
      accessibilityRole="link"
      accessibilityLabel={t('uncategorized.open')}>
      <Text style={[styles.catName, styles.rowName, styles.uncategorizedName]} numberOfLines={1}>
        {t('uncategorized.name')}
      </Text>
      <PlanTotalsCells
        grid={grid}
        textStyle={styles.numText}
        assigned={row.assigned === null ? '\u2014' : formatMoney(row.assigned)}
        activity={formatMoney(row.activity)}
        available={formatMoney(row.available)}
      />
    </Pressable>
  );
}
