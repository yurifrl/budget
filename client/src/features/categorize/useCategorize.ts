import { skipToken } from '@reduxjs/toolkit/query';
import { usePayeeGroupsQuery } from '@/budget/data/api';
import { useAppSelector } from '@/state/hooks';
import { selectActiveBudgetId } from '@/state/ui';

/** The rail and the page share one global queue and one subscription cache. */
export function useCategorizeLeft(): number | undefined {
  const budgetId = useAppSelector(selectActiveBudgetId);
  const { currentData } = usePayeeGroupsQuery(budgetId ? { budgetId } : skipToken);
  return currentData?.groups.reduce((total, group) => total + (group.pending_count ?? group.count), 0);
}
