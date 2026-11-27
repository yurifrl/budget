/** Plan grid footer: the "hidden categories" section and the add-category-group row. */
import { Pressable, Text, View } from 'react-native';

import type { MoneyFormat } from '@/domain/format';
import { planMoneyRows, type PlanMoneyRow } from '@/domain/planSections';
import { DELETED_CATEGORIES_ID, UNCATEGORIZED_ID } from '@/domain/zeroSum';
import { t } from './i18n';
import { InlineAddRow } from './InlineAddRow';
import { PlanTotalsCells } from './PlanRowCells';
import { styles } from './styles';
import type { PlanGrid } from './types';
import type { HiddenSection } from './useHiddenSection';

/** Hook-free on purpose: the SectionList remounts its footer on every screen render. */
export function PlanListFooter({
  grid,
  hidden,
  formatMoney,
}: {
  grid: Pick<PlanGrid, 'budget' | 'bm' | 'add' | 'shell' | 'showActivity' | 'phoneActivity' | 'menus'>;
  hidden: HiddenSection;
  formatMoney: MoneyFormat['formatMoney'];
}) {
  const { budget, bm, add, menus } = grid;
  const { hiddenCats } = hidden;
  // budget-vyk0: money the grid has no category row for — this month's
  // uncategorized spending, an assignment left on a deleted category, or a card
  // with no payment category — still shows as Available so the page adds up.
  const moneyRows = planMoneyRows(budget, bm);
  const moneyName = (row: PlanMoneyRow) =>
    row.name ?? (row.id === UNCATEGORIZED_ID ? t('uncategorized.name') : t('orphaned.name'));
  const moneyLabel = (row: PlanMoneyRow) =>
    row.name ?? (row.id === UNCATEGORIZED_ID ? t('uncategorized.label') : t('orphaned.label'));
  return (
    <View>
      {hiddenCats.length > 0 ? (
        <View>
          {/* N3b: the hidden money is on the page whether or not the section is
              expanded, so its aggregate renders always — the Views toggle only
              decides whether the categories themselves are listed. */}
          <Pressable
            style={styles.groupRow}
            onPress={hidden.showHiddenRow ? hidden.toggleHidden : undefined}
            accessibilityLabel={t('hidden.label')}>
            <Text style={styles.groupName}>
              {hidden.showHiddenRow ? (hidden.hiddenOpen ? '\u2304 ' : '\u25B8 ') : ''}
              {t('hidden.heading', { count: hiddenCats.length })}
            </Text>
            <View style={styles.totalsRow}>
              <PlanTotalsCells
                grid={grid}
                textStyle={styles.groupTotal}
                assigned={formatMoney(hidden.hiddenTotals.assigned)}
                activity={formatMoney(hidden.hiddenTotals.activity)}
                available={formatMoney(hidden.hiddenTotals.available)}
              />
            </View>
          </Pressable>
          {hidden.showHiddenRow && hidden.hiddenOpen
            ? hidden.hiddenRows.map((row) => (
                <View key={row.category.id} style={[styles.trow, styles.totalsRow]}>
                  <Text style={[styles.catName, styles.rowName]} numberOfLines={1}>
                    {row.category.name}
                  </Text>
                  <PlanTotalsCells
                    grid={grid}
                    textStyle={styles.numText}
                    assigned={formatMoney(row.assigned)}
                    activity={formatMoney(row.activity)}
                    available={formatMoney(row.available)}
                  />
                  <Pressable
                    style={styles.rowMenuBtn}
                    accessibilityLabel={t('hidden.restoreLabel', { name: row.category.name })}
                    onPress={() => hidden.restore(row.category.id)}>
                    <Text style={styles.rowMenuText}>{t('hidden.restore')}</Text>
                  </Pressable>
                </View>
              ))
            : null}
        </View>
      ) : null}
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
