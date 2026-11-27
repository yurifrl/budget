/**
 * Plan grid footer: the one quiet "Archived (N)" line, the money rows the grid
 * has no category for, and the add-category-group row.
 *
 * The archived categories themselves live on /archived — the plan page lists
 * none of them (owner's rule: "don't show the archive in there"), it only keeps
 * their money on the page so its totals stay honest, which is what this line
 * adds: one link, no expand. The other money row below it — the categories left
 * over from a delete made before the wizard existed — carries the page's only
 * per-row action, "Move to a category…".
 */
import { Pressable, Text, View } from 'react-native';

import { planMoneyRowsInAccount, type ArchivedLine, type PlanMoneyRow } from '@/domain/planSections';
import { DELETED_CATEGORIES_ID, UNCATEGORIZED_ID } from '@/domain/zeroSum';
import { useMoneyFormat } from '@/ui/moneyFormat';
import { t } from './i18n';
import { InlineAddRow } from './InlineAddRow';
import { PlanTotalsCells } from './PlanRowCells';
import { styles } from './styles';
import type { PlanGrid } from './types';

export function PlanListFooter({
  grid,
  archived,
  onShowAll,
}: {
  grid: PlanGrid;
  /** The archived money this month: the line's three totals and its count. */
  archived: ArchivedLine;
  /** Opens /archived (the line is the page's link). */
  onShowAll: () => void;
}) {
  const { budget, bm, account, add, menus } = grid;
  const { formatMoney } = useMoneyFormat();
  // budget-vyk0: money the grid has no category row for — this month's
  // uncategorized spending, an assignment left on a deleted category, or a card
  // payment envelope. Each gets a row so Ready to Assign plus every Available
  // on the page equals the cash in on-budget accounts. The account chip narrows
  // them too: unlabelled money belongs to "No account", an envelope to its card.
  const moneyRows = planMoneyRowsInAccount(budget, bm, account);
  const moneyName = (row: PlanMoneyRow) =>
    row.name ?? (row.id === UNCATEGORIZED_ID ? t('uncategorized.name') : t('orphaned.name'));
  const moneyLabel = (row: PlanMoneyRow) =>
    row.name ?? (row.id === UNCATEGORIZED_ID ? t('uncategorized.label') : t('orphaned.label'));
  return (
    <View>
      <Pressable
        style={[styles.trow, styles.totalsRow]}
        onPress={onShowAll}
        accessibilityRole="link"
        accessibilityLabel={t('archived.lineLabel', { count: archived.count })}>
        <Text style={[styles.catName, styles.rowName, styles.archivedLineText]} numberOfLines={1}>
          {t('archived.line', { count: archived.count })}
        </Text>
        <PlanTotalsCells
          grid={grid}
          textStyle={[styles.numText, styles.archivedLineText]}
          assigned={formatMoney(archived.assigned)}
          activity={formatMoney(archived.activity)}
          available={formatMoney(archived.available)}
        />
      </Pressable>
      {moneyRows.map((row) => (
        <View
          key={row.id}
          style={[styles.trow, styles.totalsRow]}
          accessibilityLabel={moneyLabel(row)}>
          {row.id === DELETED_CATEGORIES_ID ? (
            <View style={styles.moneyRowNameCell}>
              <Text style={[styles.catName, styles.rowName]} numberOfLines={1}>
                {moneyName(row)}
              </Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t('orphaned.moveLabel')}
                onPress={menus.startStrandedMove}>
                <Text style={styles.moneyRowAction}>{t('orphaned.move')}</Text>
              </Pressable>
            </View>
          ) : (
            <Text style={[styles.catName, styles.rowName]} numberOfLines={1}>
              {moneyName(row)}
            </Text>
          )}
          {/* The Uncategorized row has no Assigned of its own. */}
          <PlanTotalsCells
            grid={grid}
            textStyle={styles.numText}
            assigned={row.assigned === null ? '\u2014' : formatMoney(row.assigned)}
            activity={formatMoney(row.activity)}
            available={formatMoney(row.available)}
          />
        </View>
      ))}
      {add.addingGroup === 'footer' ? (
        <InlineAddRow
          placeholder={t('group.newPlaceholder')}
          accessibilityLabel={t('group.newLabel')}
          onCommit={add.commitAddGroup}
          onCancel={() => add.setAddingGroup(null)}
        />
      ) : (
        <Pressable
          style={styles.addRow}
          onPress={() => add.setAddingGroup('footer')}
          accessibilityLabel={t('group.addLabel')}>
          <Text style={styles.addRowText}>{t('group.addButton')}</Text>
        </Pressable>
      )}
    </View>
  );
}
