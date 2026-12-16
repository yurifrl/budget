/**
 * Which bundle card is open on the Bundles tab (one at a time), the "show more
 * bundles" fold, and the open card's rows. The page owns it (not the view) so
 * the rows of the open card are known where the selection bar lives: they are
 * the rows a multi-select may reach on this tab.
 */

import { useEffect, useMemo, useState } from 'react';

import type { CategorizeQueueRow } from '@/budget/data/api';

import type { BundleView, ShownBundle } from './queue.logic';
import { useBundleRows } from './useBundleRows';

export function useBundleExpansion({
  budgetId,
  view,
  goneBundleKeys,
  hiddenIds,
  bundleChangeTick,
  showing,
}: {
  budgetId: string | null;
  view: BundleView | null;
  goneBundleKeys: ReadonlySet<string>;
  /** Rows hidden from the page (filed, or waiting in the strip): not drawn inside the card either. */
  hiddenIds: ReadonlySet<string>;
  bundleChangeTick: number;
  /**
   * The Bundles tab is on screen. Off it, the open card stays open (it is
   * still open on coming back) but its rows are not read: no query stays
   * subscribed, so nothing refetches in the background of another tab.
   */
  showing: boolean;
}) {
  const [expanded, setExpanded] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);

  // A refused bundle (409) collapses so the card shows its fresh count.
  useEffect(() => {
    if (bundleChangeTick > 0) setExpanded(null);
  }, [bundleChangeTick]);

  const all = view?.all;
  // A bundle that left the queue (accepted, or the payee/suggestion changed)
  // must not stay open over a stale key.
  useEffect(() => {
    if (expanded && all && !all.some((bundle) => bundle.bundle_key === expanded)) setExpanded(null);
  }, [expanded, all]);

  const cards = useMemo(
    () => (view ? (showAll ? view.all : view.shown).filter((bundle) => !goneBundleKeys.has(bundle.bundle_key)) : []),
    [view, showAll, goneBundleKeys],
  );
  const folded = useMemo(
    () => (view ? view.hidden.filter((bundle) => !goneBundleKeys.has(bundle.bundle_key)) : []),
    [view, goneBundleKeys],
  );
  // Only a card that is drawn has rows on screen.
  const openBundle: ShownBundle | null = cards.find((bundle) => bundle.bundle_key === expanded) ?? null;
  const rows = useBundleRows(budgetId, showing ? openBundle : null);
  const shownRows: CategorizeQueueRow[] = useMemo(
    () => rows.rows.filter((row) => !hiddenIds.has(row.transaction_id)),
    [rows.rows, hiddenIds],
  );

  return {
    expanded: openBundle?.bundle_key ?? null,
    toggle: (key: string) => setExpanded((open) => (open === key ? null : key)),
    showAll,
    toggleShowAll: () => setShowAll((open) => !open),
    cards,
    folded,
    /** The open card's rows (paging state included) and the ones drawn. */
    rows,
    shownRows,
  };
}

export type BundleExpansion = ReturnType<typeof useBundleExpansion>;
