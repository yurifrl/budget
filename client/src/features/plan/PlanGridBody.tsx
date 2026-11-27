/**
 * The Plan grid's body — selection bar, column header, group headers, rows and
 * the list itself — mounted by BOTH screens: Plan (every live category) and
 * Archived (the same grid, sections filtered to archived categories). One
 * implementation, so a group header can never sit over columns its rows do not
 * have and the two pages cannot drift apart.
 */
import type { ReactNode } from 'react';
import { SectionList, Text, View } from 'react-native';

import { planItemKey, type PlanSection } from '@/domain/planSections';

import { SelectionBar } from './BundleMenus';
import { isBundleItem } from './BundleRow';
import { InlineAddRow } from './InlineAddRow';
import { PlanBundleRow } from './PlanBundleRow';
import { PlanCategoryRow } from './PlanCategoryRow';
import { PlanGroupHeader } from './PlanGroupHeader';
import { t } from './i18n';
import { styles } from './styles';
import type { PlanGrid } from './types';

export function PlanGridBody({
  grid,
  sections,
  first,
  footer,
}: {
  grid: PlanGrid;
  sections: readonly PlanSection[];
  /** What opens the list, above every group (the Plan's Uncategorized Transactions). */
  first?: ReactNode;
  /** What hangs below the last group (the Plan's money rows and add-group row). */
  footer?: ReactNode;
}) {
  const { shell, selection, numpad, menus, anchorAt, add } = grid;
  const checkedRows = selection.checkedRows;

  return (
    <View style={{ flex: 1 }}>
      {checkedRows.size >= 2 ? (
        <SelectionBar
          count={checkedRows.size}
          onClear={selection.clearChecked}
          onBundle={(px, py) => anchorAt(px, py, (x, y) => menus.setBundlePop({ x, y, ids: [...checkedRows] }))}
        />
      ) : null}
      {/* table header */}
      <View style={styles.thead}>
        <Text style={[styles.theadText, { flex: 1 }]}>{t('screen.headerCategory')}</Text>
        <Text style={[styles.theadText, styles.colNum, shell.isPhone && styles.colNumPhone]}>
          {grid.phoneActivity ? t('screen.headerActivity') : t('screen.headerAssigned')}
        </Text>
        {grid.showActivity ? <Text style={[styles.theadText, styles.colNum]}>{t('screen.headerActivity')}</Text> : null}
        <Text style={[styles.theadText, styles.colAvail, shell.isPhone && styles.colAvailPhone]}>
          {t('screen.headerAvailable')}
        </Text>
      </View>
      <SectionList
        sections={sections}
        keyExtractor={(c) => planItemKey(c)}
        stickySectionHeadersEnabled={false}
        ref={numpad.planListRef}
        scrollEventThrottle={16}
        ListHeaderComponent={first ? () => first : undefined}
        onScroll={numpad.onListScroll}
        ListFooterComponent={footer ? () => footer : undefined}
        renderSectionHeader={({ section }) => (
          <PlanGroupHeader grid={grid} group={section.group} categories={section.groupCats} />
        )}
        renderItem={({ item: c, section }) => {
          if (typeof c === 'string') {
            return (
              <InlineAddRow
                placeholder={t('screen.newCategoryPlaceholder')}
                accessibilityLabel={t('screen.newCategoryLabel')}
                onCommit={(name) => add.commitAddCategory(section.group.id, name)}
                onCancel={add.cancelAddCategory}
              />
            );
          }
          if (isBundleItem(c)) return <PlanBundleRow grid={grid} item={c} />;
          return <PlanCategoryRow grid={grid} category={c} />;
        }}
      />
    </View>
  );
}
