/** Plan grid footer: the "hidden categories" section and the add-category-group row. */
import { Pressable, Text, View } from 'react-native';

import type { MoneyFormat } from '@/domain/format';
import { planMoneyRows, type PlanMoneyRow } from '@/domain/planSections';
import { categoryFigures, UNCATEGORIZED_ID } from '@/domain/zeroSum';
import { t } from './i18n';
import { InlineAddRow } from './InlineAddRow';
import { styles } from './styles';
import type { PlanGrid } from './types';
import type { HiddenSection } from './useHiddenSection';

/** Hook-free on purpose: the SectionList remounts its footer on every screen render. */
export function PlanListFooter({
  grid,
  hidden,
  formatMoney,
}: {
  grid: Pick<PlanGrid, 'budget' | 'bm' | 'add' | 'showActivity' | 'phoneActivity'>;
  hidden: HiddenSection;
  formatMoney: MoneyFormat['formatMoney'];
}) {
  const { budget, bm, add } = grid;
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
      {hidden.showHiddenRow && hiddenCats.length > 0 ? (
        <View>
          <Pressable
            style={styles.groupRow}
            onPress={hidden.toggleHidden}
            accessibilityLabel={t('hidden.label')}>
            <Text style={styles.groupName}>
              {hidden.hiddenOpen ? '⌄' : '▸'} {t('hidden.heading', { count: hiddenCats.length })}
            </Text>
            <View style={{ flexDirection: 'row', alignItems: 'center' }}>
              {/* YNAB keeps the hidden money out of the group total and shows it
                  here as a roll-up with the same three columns as a category. */}
              <Text style={[styles.groupTotal, styles.colNum]}>{formatMoney(hidden.hiddenTotals.assigned)}</Text>
              <Text style={[styles.groupTotal, styles.colNum]}>{formatMoney(hidden.hiddenTotals.activity)}</Text>
              <Text style={[styles.groupTotal, styles.colAvail]}>{formatMoney(hidden.hiddenTotals.available)}</Text>
            </View>
          </Pressable>
          {hidden.hiddenOpen
            ? hiddenCats.map((c) => (
                <View
                  key={c.id}
                  style={[styles.trow, { flexDirection: 'row', alignItems: 'center' }]}>
                  <Text style={[styles.catName, { flex: 1 }]} numberOfLines={1}>
                    {c.name}
                  </Text>
                  <Text style={[styles.numText, styles.colAvail]}>
                    {formatMoney(categoryFigures(bm, c.id).available)}
                  </Text>
                  <Pressable
                    style={styles.rowMenuBtn}
                    accessibilityLabel={t('hidden.restoreLabel', { name: c.name })}
                    onPress={() => hidden.restore(c.id)}>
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
          style={[styles.trow, { flexDirection: 'row', alignItems: 'center' }]}
          accessibilityLabel={moneyLabel(row)}>
          <Text style={[styles.catName, { flex: 1 }]} numberOfLines={1}>
            {moneyName(row)}
          </Text>
          {/* Same three columns as a category row, so the page's columns add up
              (budget-vyk0). The Uncategorized row has no Assigned of its own. */}
          <Text style={[styles.numText, styles.colNum]}>
            {grid.phoneActivity
              ? formatMoney(row.activity)
              : row.assigned === null
                ? '—'
                : formatMoney(row.assigned)}
          </Text>
          {grid.showActivity ? (
            <Text style={[styles.numText, styles.colNum]}>{formatMoney(row.activity)}</Text>
          ) : null}
          <Text style={[styles.numText, styles.colAvail]}>{formatMoney(row.available)}</Text>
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
