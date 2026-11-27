/**
 * Plan — the assign-to-categories screen (spec: budget-screens; tasks 5.x).
 *
 * Also the Archived page: `show="archived"` mounts the SAME grid (column
 * header, group headers, rows, menus, numpad, selection, person filter) with
 * the sections filtered to archived categories, so the two pages read, total
 * and narrow identically. All the wiring lives in `usePlanGrid`, the body in
 * `PlanGridBody`; this file only decides which chrome each page wears.
 *
 * All derived values come from the domain engine, every change goes through
 * `budgetApi` mutations.
 */
import { useRouter } from 'expo-router';
import { ActivityIndicator, Text, View } from 'react-native';

import { useAppDispatch } from '@/state/hooks';

import { selectCategory } from '@/state/ui';
import type { PlanGridShow } from '@/domain/planSections';
import { uncategorizedFacts } from '@/domain/uncategorized';
import { UNCATEGORIZED_ID } from '@/domain/zeroSum';
import { PersonFilterBar, planCaption } from '@/features/people';
import { useBudgetShell } from '@/shell/context';
import { colors } from '@/ui/theme';

import { AccountFilterBar, accountCaption } from './AccountFilterBar';
import { CategoryInspector } from './CategoryInspector';
import { MonthSummary } from './MonthSummary';
import { PlanGridBody } from './PlanGridBody';
import { PlanListFooter } from './PlanListFooter';
import { PlanMenus } from './PlanMenus';
import { PlanOverlays } from './PlanOverlays';
import { PlanToolbar } from './PlanToolbar';
import { PlanTopbar } from './PlanTopbar';
import { UncategorizedInspector } from './UncategorizedInspector';
import { UncategorizedRow } from './UncategorizedRow';
import { t } from './i18n';
import { styles } from './styles';
import { usePlanGrid } from './usePlanGrid';

export function PlanScreen({ show = 'live' }: { show?: PlanGridShow }) {
  const shell = useBudgetShell();
  const dispatch = useAppDispatch();
  const router = useRouter();
  const model = usePlanGrid(show);
  const { grid, sections, screenRef } = model;

  if (!grid) {
    return (
      <View style={styles.center}>
        {model.error ? (
          <Text style={{ color: colors.redFg, padding: 24, textAlign: 'center' }}>{model.error}</Text>
        ) : (
          <ActivityIndicator color={colors.indigo2} />
        )}
        {model.isLoading ? <Text style={{ color: colors.faint, marginTop: 10 }}>{t('screen.loading')}</Text> : null}
      </View>
    );
  }

  const { budget, budgetId, bm, month, byPerson, account, selectedId, overlays } = grid;
  const selected = selectedId ? budget.categories.find((c) => c.id === selectedId) : undefined;
  const archived = show === 'archived';
  // YNAB parity §3: the month's uncategorized money opens the list, with the
  // count and the breakdown the engine counted (budget-vzyx), narrowed to the
  // account chip (budget-4u4d item 3). The Archived page is a destination for
  // categories, so it never shows the row.
  const uncategorized = archived ? null : uncategorizedFacts(bm, account);
  const uncategorizedOpen = uncategorized !== null && selectedId === UNCATEGORIZED_ID;

  return (
    <View ref={screenRef} style={[styles.screen, !shell.isDesktop && { paddingTop: shell.contentTopPad }]}>
      {archived ? (
        <View style={styles.archivedHead}>
          <Text style={styles.archivedTitle}>{t('archived.pageTitle')}</Text>
          <Text style={styles.archivedHint}>{t('archived.pageHint')}</Text>
          {sections.length === 0 ? <Text style={styles.archivedHint}>{t('archived.pageEmpty')}</Text> : null}
        </View>
      ) : null}
      <PlanTopbar grid={grid} />
      {/* The plan's own controls (undo, views, filter chips) act on the month's
          assignment work; the Archived page is a destination, not a workbench. */}
      {archived ? null : <PlanToolbar grid={grid} />}

      <PersonFilterBar byPerson={byPerson} budgetId={budgetId} caption={planCaption(byPerson)} showOwnsNoneHint />

      {/* The account row narrows the same grid as the person row; both apply. */}
      <AccountFilterBar budget={budget} caption={accountCaption(budget, grid.account)} />

      <View style={{ flex: 1, flexDirection: 'row' }}>
        <PlanGridBody
          grid={grid}
          sections={sections}
          first={
            uncategorized ? (
              <UncategorizedRow grid={grid} facts={uncategorized} onOpen={() => router.push('/categorize')} />
            ) : undefined
          }
          footer={
            archived ? undefined : (
              <PlanListFooter grid={grid} archived={model.archived} onShowAll={() => router.push('/archived')} />
            )
          }
        />

        {/* inspector: fixed panel on desktop, slide-over otherwise */}
        {shell.isDesktop && !selected && !uncategorizedOpen ? (
          <View style={styles.summaryPanel}>
            <MonthSummary
              key={`${budgetId}:${month}:${account}`}
              budget={budget}
              budgetId={budgetId}
              bm={bm}
              month={month}
              activityMap={byPerson.activity}
              person={byPerson.person}
              account={account}
              scopeLabel={byPerson.scopeLabel}
            />
          </View>
        ) : null}
        {uncategorizedOpen && uncategorized ? (
          <UncategorizedInspector
            facts={uncategorized}
            budget={budget}
            overlay={!shell.isDesktop}
            onClose={() => dispatch(selectCategory(null))}
            onOpenCategorize={() => router.push('/categorize')}
          />
        ) : null}
        {selected ? (
          <CategoryInspector
            budget={budget}
            budgetId={budgetId}
            month={month}
            category={selected}
            overlay={!shell.isDesktop}
            onClose={() => dispatch(selectCategory(null))}
            activityMap={byPerson.activity}
            personName={byPerson.label}
            onMoveMoney={(req) => overlays.setMoveReq(req)}
            onAutoAssign={() => overlays.setAutoAssignOpen(true)}
          />
        ) : null}
      </View>

      <PlanOverlays grid={grid} />
      <PlanMenus grid={grid} />
    </View>
  );
}
