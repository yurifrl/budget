/**
 * Archived — the Archived categories page: the plan grid's own rows, read
 * through one filter (archived categories keep their money and transactions).
 * One section per category group, drawn with the grid's styles and cells, so a
 * category reads the same here as it did on the plan; each row's action puts it
 * back on the plan. Reached from the menu and from the plan's footer.
 */
import { useMemo } from 'react';
import { ActivityIndicator, Pressable, SectionList, StyleSheet, Text, View } from 'react-native';

import { useAppSelector } from '@/state/hooks';

import { useSetCategoryHiddenMutation } from '@/budget/data/api';
import { formatMonth, type MoneyFormat } from '@/domain/format';
import { PERSON_ALL } from '@/domain/people';
import { archivedSections, type ArchivedRow, type ArchivedSection } from '@/domain/planSections';
import type { CategoryGroup } from '@/domain/types';
import type { FigureTotals } from '@/domain/zeroSum';
import { useMoneyFormat } from '@/ui/moneyFormat';
import { colors } from '@/ui/theme';

import { useBudgetShell } from '@/shell/context';
import { selectActiveMonth } from '@/state/ui';
import { useBudgetModel } from '@/state/useBudgetModel';
import { useBudgetMonth } from '@/state/useBudgetMonth';
import { t } from './i18n';
import { PlanTotalsCells, type TotalsColumns } from './PlanRowCells';
import { styles } from './styles';

/** A SectionList section: the page's group, its rows as `data` and its totals. */
interface PageSection extends ArchivedSection {
  data: readonly ArchivedRow[];
}

export function ArchivedScreen() {
  const { formatMoney } = useMoneyFormat();
  const shell = useBudgetShell();
  const { budget, budgetId, isLoading, error } = useBudgetModel();
  const month = useAppSelector((s) => selectActiveMonth(s));
  const bm = useBudgetMonth(budget, month);
  const [setCategoryHidden] = useSetCategoryHiddenMutation();

  // Household-wide: the page is a destination, not the plan's owner-filtered view.
  const sections = useMemo(
    () =>
      (budget ? archivedSections(budget, bm, PERSON_ALL, null) : []).map(
        (section): PageSection => ({ ...section, data: section.rows }),
      ),
    [budget, bm],
  );
  const grid: TotalsColumns = { shell, showActivity: !shell.isPhone, phoneActivity: false };
  const unarchive = (categoryId: string) => {
    if (budgetId) void setCategoryHidden({ budgetId, categoryId, hidden: false });
  };

  return (
    <View style={[styles.screen, !shell.isDesktop && { paddingTop: shell.contentTopPad }]}>
      <View style={s.head}>
        <Text style={styles.monthLabel}>{t('archived.pageTitle')}</Text>
        <Text style={s.month}>{formatMonth(month)}</Text>
      </View>
      <Text style={s.hint}>{t('archived.pageHint')}</Text>
      {isLoading ? (
        <View style={styles.center}>
          <ActivityIndicator color={colors.text} />
          <Text style={s.message}>{t('screen.loading')}</Text>
        </View>
      ) : error ? (
        <Text style={s.message}>{error}</Text>
      ) : (
        <>
          {sections.length > 0 ? (
            <View style={styles.thead}>
              <Text style={[styles.theadText, s.nameCol]}>{t('screen.headerCategory')}</Text>
              <Text style={[styles.theadText, styles.colNum, shell.isPhone && styles.colNumPhone]}>
                {t('screen.headerAssigned')}
              </Text>
              {grid.showActivity ? (
                <Text style={[styles.theadText, styles.colNum]}>{t('screen.headerActivity')}</Text>
              ) : null}
              <Text style={[styles.theadText, styles.colAvail, shell.isPhone && styles.colAvailPhone]}>
                {t('screen.headerAvailable')}
              </Text>
            </View>
          ) : null}
          <SectionList
            sections={sections}
            keyExtractor={(row) => row.category.id}
            stickySectionHeadersEnabled={false}
            renderSectionHeader={({ section }) => (
              <GroupRow
                grid={grid}
                group={section.group}
                totals={section.totals}
                formatMoney={formatMoney}
              />
            )}
            renderItem={({ item: row }) => (
              <View style={[styles.trow, styles.totalsRow]}>
                <Text style={[styles.catName, styles.rowName]} numberOfLines={1}>
                  {row.category.name}
                </Text>
                <PlanTotalsCells
                  grid={grid}
                  textStyle={styles.numText}
                  assigned={formatMoney(row.figures.assigned)}
                  activity={formatMoney(row.figures.activity)}
                  available={formatMoney(row.figures.available)}
                />
                <Pressable
                  style={styles.rowMenuBtn}
                  accessibilityLabel={t('archived.unarchiveLabel', { name: row.category.name })}
                  onPress={() => unarchive(row.category.id)}>
                  <Text style={styles.rowMenuText}>{t('archived.unarchive')}</Text>
                </Pressable>
              </View>
            )}
            ListEmptyComponent={<Text style={s.message}>{t('archived.pageEmpty')}</Text>}
            contentContainerStyle={s.list}
          />
        </>
      )}
    </View>
  );
}

/** A group's header: its name and the sum of its archived rows. */
function GroupRow({
  grid,
  group,
  totals,
  formatMoney,
}: {
  grid: TotalsColumns;
  group: CategoryGroup;
  totals: FigureTotals;
  formatMoney: MoneyFormat['formatMoney'];
}) {
  return (
    <View style={styles.groupRow}>
      <Text style={styles.groupName} numberOfLines={1}>
        {group.name}
      </Text>
      <PlanTotalsCells
        grid={grid}
        textStyle={styles.groupTotal}
        assigned={formatMoney(totals.assigned)}
        activity={formatMoney(totals.activity)}
        available={formatMoney(totals.available)}
      />
    </View>
  );
}

const s = StyleSheet.create({
  head: { flexDirection: 'row', alignItems: 'baseline', gap: 12, paddingHorizontal: 20, paddingTop: 16 },
  month: { color: colors.muted, fontSize: 13, fontWeight: '600' },
  hint: { color: colors.muted, fontSize: 13, paddingHorizontal: 20, paddingTop: 6, paddingBottom: 12 },
  message: { color: colors.muted, fontSize: 13, paddingHorizontal: 20, paddingVertical: 24 },
  list: { paddingBottom: 48 },
  nameCol: { flex: 1 },
});
