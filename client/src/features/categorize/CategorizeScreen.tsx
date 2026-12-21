/**
 * "Categorize" (mock ev-2d6f08 / ev-9784fa): the header with the confidence
 * threshold and four tabs, each its own URL (`tabs.logic.ts`): Bundles
 * (`/categorize`), One by one (`/categorize/one`), Transfers
 * (`/categorize/transfers`) and None (`/categorize/none`).
 *
 * This component is the route LAYOUT of `/categorize` (`app/(budget)/categorize/_layout.tsx`);
 * the tab routes under it render nothing. So switching tab changes the URL
 * while the page, with its accept flow, undo stack, strip and toasts, stays
 * mounted; the page reads its tab from the URL.
 */

import { Slot } from 'expo-router';
import { useRef } from 'react';
import { Platform, ScrollView, StyleSheet, Text, View, type ViewInstance } from 'react-native';

import { tCommon } from '@shared/i18n/common';

import { useGetBudgetsQuery } from '@/budget/data/api';
import { TransferToast } from '@/features/transfers';
import { useBudgetShell } from '@/shell/context';
import { useAppSelector } from '@/state/hooks';
import { selectActiveBudgetId } from '@/state/ui';
import { useBudgetModel } from '@/state/useBudgetModel';
import { ActionToast, SettingsCardFailed } from '@/ui/bits';
import { colors } from '@/ui/theme';

import { pendingSkips, toastActionable } from './accept.logic';
import { BundlesView } from './BundlesView';
import { CategorizeSelectionBar } from './CategorizeSelectionBar';
import { EmptyNote, ErrorBanner } from './CategorizeBits';
import { HeaderCard } from './HeaderCard';
import { RunCard } from './RunCard';
import { t } from './i18n';
import { NoneView } from './NoneView';
import { OneByOneView } from './OneByOneView';
import { PendingSkipsStrip } from './PendingSkipsStrip';
import { pageKey } from './page.logic';
import { selectionBarBottom, selectionContentPad } from './selection.logic';
import { useBlurAfterPointerPress, useFieldFocused } from './useCategorizeKeys';
import { useCategorizeRun } from './useCategorizeRun';
import { useCategorizePage } from './useCategorizePage';
import { TabSegments } from './TabSegments';
import { noneCountLabel } from './nonePayees.logic';
import { transferCountLabel } from './transferPayees.logic';
import { CATEGORIZE_VIEWS, emptyTabNote, type CategorizeViewMode, type TabCounts } from './tabs.logic';
import { TransfersView } from './TransfersView';

/**
 * Keyed by the active budget: switching budget in place (Settings, Open budget)
 * remounts the page, so its queue focus, filed lines, undo stack, strip and
 * toasts all belong to ONE budget. Rows still in the strip are handed to the
 * leave prompt (Send and leave / Keep them and leave / Stay) by the unmount.
 */
export function CategorizeScreen() {
  const budgetId = useAppSelector(selectActiveBudgetId);
  return (
    <>
      <CategorizePage key={pageKey(budgetId)} />
      {/* The tab routes: they render nothing, the page above reads the URL. */}
      <Slot />
    </>
  );
}

/** A tab route under the layout: the page itself is the layout. */
export function CategorizeTabRoute() {
  return null;
}

function CategorizePage() {
  const shell = useBudgetShell();
  const { budget } = useBudgetModel();
  const rootRef = useRef<ViewInstance>(null);
  const page = useCategorizePage(rootRef);
  useBlurAfterPointerPress();
  const fieldFocused = useFieldFocused();
  const counts = page.queue.counts;
  const waiting = { queueLeft: counts?.left_to_categorize ?? 0, transfers: page.tabCounts.transfers };
  const run = useCategorizeRun({ budgetId: page.budgetId, onFinished: page.refresh });
  // A run uses the budget owner's Jev key, so a member is told to ask them.
  const isOwner = useGetBudgetsQuery().data?.find((row) => row.id === page.budgetId)?.is_owner ?? false;
  const acceptToast = page.accept.state.toast !== null;
  const tabToast = page.nonePayees.toast ?? page.transferPayees.toast;
  const matcherToast = tabToast !== null;
  const selecting = page.selection.count > 0;
  // The bar goes above the toasts; the list gets room to scroll clear of it.
  const barBottom = selectionBarBottom({ accept: acceptToast, matcher: matcherToast });
  const contentPad = selecting ? { paddingBottom: selectionContentPad(barBottom, !shell.isDesktop) } : null;

  return (
    <View ref={rootRef} style={[styles.screen, !shell.isDesktop && { paddingTop: shell.contentTopPad }]}>
      <ScrollView contentContainerStyle={[styles.content, contentPad]} keyboardShouldPersistTaps="handled">
        <View style={styles.head}>
          <View style={styles.headText}>
            <Text style={styles.title}>{t('screen.title')}</Text>
            {page.queue.subtitle ? <Text style={styles.subtitle}>{page.queue.subtitle}</Text> : null}
          </View>
          <ViewTabs
            view={page.view}
            counts={page.tabCounts}
            noneTotal={page.viewModel?.manualCount ?? page.tabCounts.none.transactions}
            transfersLoading={page.transferPayees.loading}
            onChange={page.setView}
          />
        </View>

        <HeaderCard
          threshold={page.threshold}
          onThreshold={(value) => void page.commitThreshold(value)}
          thresholdDisabled={page.savingThreshold}
          left={counts?.left_to_categorize}
        />

        <RunCard run={run} isOwner={isOwner} />

        {page.error ? <ErrorBanner message={page.error} onDismiss={page.dismissError} /> : null}

        {page.queue.isLoading ? <Text style={styles.note}>{t('queue.loading')}</Text> : null}
        {page.queue.isError && !page.queue.data ? (
          <SettingsCardFailed
            message={t('queue.failed')}
            retryLabel={tCommon('retry')}
            onRetry={page.refresh}
          />
        ) : null}

        <PendingSkipsStrip
          skips={pendingSkips(page.accept.state)}
          onCancel={page.cancelSkip}
          onDone={() => void page.accept.sendSkips()}
          busy={!page.accept.idle}
        />

        {page.reloading ? <Text style={styles.note}>{t('queue.updating')}</Text> : null}
        <View pointerEvents={page.reloading ? 'none' : 'auto'} style={page.reloading ? styles.reloading : undefined}>

        {page.viewModel && page.view === 'bundles' ? (
          <BundlesView
            budgetId={page.budgetId}
            view={page.viewModel}
            threshold={page.threshold}
            idle={page.accept.idle && !page.reloading}
            expansion={page.bundles}
            selection={page.selection.selection}
            onAcceptBundle={(bundle, rows) => void page.accept.acceptBundle(bundle, rows)}
            onPickBundleCategory={(bundle, category) => void page.accept.pickBundleCategory(bundle, category)}
            onAcceptAll={() => void page.accept.acceptAll(page.viewModel?.all ?? [])}
            onFileRow={(row, suggestion) => void page.accept.fileRow(row, suggestion)}
            onPickCategory={(row, category) => void page.accept.pickCategory(row, category)}
          />
        ) : null}
        {page.view === 'bundles' && page.viewModel && page.viewModel.acceptAllCount === 0 && counts ? (
          <EmptyNote text={emptyTabNote('bundles', waiting)} />
        ) : null}

        {page.view === 'one' && page.queue.data ? (
          <OneByOneView
            budgetId={page.budgetId}
            flow={page.oneByOne}
            queueLeft={counts?.left_to_categorize ?? 0}
            loadedRows={page.queue.data.rows.length}
            emptyNote={emptyTabNote('one', waiting)}
          />
        ) : null}

        {page.view === 'transfers' ? (
          <TransfersView transfers={page.transferPayees} accounts={budget?.accounts ?? []} />
        ) : null}

        {page.view === 'none' && page.viewModel ? (
          <NoneView
            budgetId={page.budgetId}
            groups={page.noneGroups}
            count={page.viewModel.manualCount}
            threshold={page.threshold}
            idle={page.accept.idle && !page.reloading}
            onFileRow={(row, suggestion) => void page.accept.fileRow(row, suggestion)}
            onPickCategory={(row, category) => void page.accept.pickCategory(row, category)}
            onSetCategory={page.nonePayees.setCategory}
            onShowAll={page.loadAllRows}
            loadingAll={page.growing}
            emptyNote={emptyTabNote('none', waiting)}
            selection={page.selection.selection}
          />
        ) : null}
        </View>
      </ScrollView>

      <CategorizeSelectionBar
        budgetId={page.budgetId}
        selection={page.selection}
        disabled={!page.accept.idle || page.reloading}
        bottom={barBottom}
      />

      {page.accept.state.toast ? (
        <ActionToast
          message={page.accept.state.toast.label}
          leading={toastIsPendingSkip(page.accept.state) ? null : '✓'}
          actionLabel={toastActionable(page.accept.state) ? t('undo') : undefined}
          actionKey={page.view === 'one' && Platform.OS === 'web' && !fieldFocused ? 'Z' : undefined}
          onAction={page.undoLast}
        />
      ) : null}
      {/*
       * The matcher's own toast (linked · Undo) lives at screen level, outside
       * the scroll: it must stay put while the page scrolls. The shell's
       * floating + Transaction pill is hidden on this route, so the only thing
       * it must clear is the accept toast: when both are up, this one goes above
       * it instead of over it.
       */}
      {tabToast ? (
        <View
          pointerEvents="box-none"
          style={[styles.toastHost, page.accept.state.toast ? styles.toastHostStacked : null]}>
          <TransferToast toast={tabToast} />
        </View>
      ) : null}
    </View>
  );
}

/** A pending skip has not happened yet, so its toast carries no check mark. */
function toastIsPendingSkip(state: Parameters<typeof toastActionable>[0]): boolean {
  const seq = state.toast?.seq;
  return state.stack.some((entry) => entry.kind === 'skip' && entry.seq === seq);
}

const VIEW_LABEL: Record<CategorizeViewMode, () => string> = {
  bundles: () => t('view.bundles'),
  one: () => t('view.oneByOne'),
  transfers: () => t('view.transfers'),
  none: () => t('view.none'),
};

function ViewTabs({
  view,
  counts,
  noneTotal,
  transfersLoading,
  onChange,
}: {
  view: CategorizeViewMode;
  counts: TabCounts;
  noneTotal: number;
  transfersLoading: boolean;
  onChange: (view: CategorizeViewMode) => void;
}) {
  return (
    <TabSegments
      items={CATEGORIZE_VIEWS.map((id) =>
        id === 'transfers'
          ? {
              id,
              label: VIEW_LABEL[id](),
              count: transferCountLabel(counts.transfers, transfersLoading),
              empty: !transfersLoading && counts.transfers.payees === 0,
            }
          : id === 'none'
            ? {
                id,
                label: VIEW_LABEL[id](),
                count: noneCountLabel(counts.none, noneTotal),
                empty: counts.none.transactions === 0,
              }
            : { id, label: VIEW_LABEL[id](), count: counts[id] },
      )}
      selected={view}
      onChange={onChange}
      accessibilityLabel={t('view.label')}
    />
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  content: { padding: 22, paddingBottom: 88, gap: 14, width: '100%', maxWidth: 1400, alignSelf: 'center' },
  head: { flexDirection: 'row', alignItems: 'flex-start', justifyContent: 'space-between', gap: 16, flexWrap: 'wrap' },
  headText: { gap: 3, flexBasis: 260, flexGrow: 1, minWidth: 0 },
  title: { color: colors.text, fontSize: 24, fontWeight: '700', letterSpacing: -0.5 },
  subtitle: { color: colors.muted, fontSize: 12.5 },
  reloading: { opacity: 0.45 },
  note: { color: colors.muted, fontSize: 13, paddingVertical: 8 },
  /** The matcher's toast host: full-bleed, so the toast keeps its own placement. */
  toastHost: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0 },
  /** Both toasts at once: the matcher's goes above the accept one (≈38 + 18 gap) instead of over it. */
  toastHostStacked: { bottom: 64 },
});
