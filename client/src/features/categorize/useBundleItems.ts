/**
 * Every row of one bundle as accept pairs, read fresh from the queue page by
 * page at the contract's 200-row cap: what a bundle accept, a picked category
 * for a bundle with a manually picked category (and accept-all only while
 * pending skips require explicit pairs).
 */

import { budgetApi, type CategorizeDecisionItem } from '@/budget/data/api';
import { useAppDispatch } from '@/state/hooks';

import type { ShownBundle } from './queue.logic';

/** The queue contract's page cap; bundle rows page through it. */
const QUEUE_PAGE = 200;

export function useBundleItems(budgetId: string | null) {
  const dispatch = useAppDispatch();
  /** Every row of `bundle`, filed with `categoryId`. */
  return async (bundle: ShownBundle, categoryId: string): Promise<CategorizeDecisionItem[]> => {
    if (!budgetId) return [];
    const items: CategorizeDecisionItem[] = [];
    for (let offset = 0; offset < bundle.serverCount; offset += QUEUE_PAGE) {
      const page = await dispatch(
        budgetApi.endpoints.getCategorizeQueue.initiate(
          { budgetId, bundle: bundle.bundle_key, limit: QUEUE_PAGE, offset },
          { subscribe: false, forceRefetch: true },
        ),
      ).unwrap();
      for (const row of page.rows) items.push({ transaction_id: row.transaction_id, category_id: categoryId });
      if (page.rows.length < QUEUE_PAGE) break;
    }
    return items;
  };
}
