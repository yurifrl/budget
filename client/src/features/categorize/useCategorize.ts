/**
 * Thin wiring shared by the shell and the page: the rail's "left to
 * categorize" count. The queue's counts cover the WHOLE queue, so one row is
 * enough for the badge.
 *
 * The badge never polls and does not refetch on focus/reconnect; it refreshes
 * only when the revision watcher (or a local write) invalidates the queue. When
 * a completed read says zero and the budget revision has not moved since, the
 * badge skips the subscription entirely and keeps showing 0 — there is no
 * smaller client-side "uncategorized" count in the budget list to gate on.
 */

import { skipToken } from '@reduxjs/toolkit/query';
import { usePathname } from 'expo-router';
import { useEffect, useState, useSyncExternalStore } from 'react';

import { budgetApi, CATEGORIZE_COUNT_LIMIT, useGetCategorizeQueueQuery } from '@/budget/data/api';
import { useAppSelector } from '@/state/hooks';
import { selectActiveBudgetId } from '@/state/ui';

import { queueLeaving } from './accept.logic';
import { leaveStore, onCategorizeRoute } from './leave.store';
import { QUEUE_PAGE } from './queue.logic';

type ZeroSync = { budgetId: string; revision: number };

export function useCategorizeLeft(): number | undefined {
  const budgetId = useAppSelector(selectActiveBudgetId);
  const pathname = usePathname();
  const onCategorize = onCategorizeRoute(pathname);
  // Selector only: the shell's watcher owns the one revision poll.
  const revision = useAppSelector((s) =>
    budgetId ? budgetApi.endpoints.getBudgetRevision.select({ budgetId })(s).data?.revision : undefined,
  );
  // While the Categorize page is open it owns the queue read (the page's full
  // read, delayed behind the Transfers tab when needed); the badge reuses that
  // cache entry instead of firing its own limit=1 request.
  const pageLeft = useAppSelector((s) =>
    budgetId && onCategorize
      ? budgetApi.endpoints.getCategorizeQueue.select({ budgetId, limit: QUEUE_PAGE })(s).data?.counts
          .left_to_categorize
      : undefined,
  );
  const [knownZero, setKnownZero] = useState<ZeroSync | null>(null);

  const zeroStillFresh =
    budgetId != null && revision !== undefined && knownZero?.budgetId === budgetId && knownZero.revision === revision;
  const query = useGetCategorizeQueueQuery(
    zeroStillFresh || !budgetId || onCategorize
      ? skipToken
      : { budgetId, limit: CATEGORIZE_COUNT_LIMIT },
    {
      refetchOnFocus: false,
      refetchOnReconnect: false,
    },
  );
  const left = onCategorize ? pageLeft : zeroStillFresh ? 0 : query.data?.counts.left_to_categorize;

  useEffect(() => {
    if (!budgetId || revision === undefined || left === undefined) return;
    setKnownZero(left === 0 ? { budgetId, revision } : null);
  }, [budgetId, revision, left]);

  // Rows waiting in the "Leaving uncategorized" strip are still counted by the
  // server until Done; the header leaves them out, so the badge does too — by
  // the same rule, so a skipped Jev transfer answer (never in the queue) moves
  // neither of them.
  const leaving = useSyncExternalStore(
    leaveStore.subscribe,
    () => (budgetId ? queueLeaving(leaveStore.getState().live[budgetId] ?? []).length : 0),
  );
  if (zeroStillFresh) return 0;
  return left === undefined ? undefined : Math.max(0, left - leaving);
}
