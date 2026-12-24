import { useMemo, useState } from 'react';
import type { MergeItem } from '@shared/contracts/categorize';
import type { PayeeAdminRow } from '@/budget/data/rows';
import { useGroupWork } from '@/features/categorize';
import { payeeDirectory, type DirectoryFilter } from './directory.logic';

export function useDirectoryReview(
  budgetId: string,
  payees: PayeeAdminRow[],
  closed: ReadonlySet<string>,
  search: string,
) {
  const [filter, setFilter] = useState<DirectoryFilter>('review');
  const [dismissed, setDismissed] = useState<string[]>([]);
  const { data, query, threshold, run, report, busy, status, failed, retry, undoLast, undoState } =
    useGroupWork(budgetId);
  const groups = useMemo(
    () => payeeDirectory(payees, data, closed, filter, search, threshold, dismissed),
    [payees, data, closed, filter, search, threshold, dismissed],
  );
  function ask(selected: PayeeAdminRow[]) {
    const names = selected.length ? selected.map((p) => p.name) : undefined;
    return run({ budget_id: budgetId, action: 'suggest', payee_names: names }, (count) => {
      if (count) {
        setDismissed([]);
        setFilter('review');
      }
    });
  }
  function consolidate(merges: MergeItem[]) {
    return run({ budget_id: budgetId, action: 'merge', merges }, () => setFilter('consolidated'));
  }
  return {
    groups,
    filter,
    setFilter,
    ask,
    consolidate,
    busy,
    failed,
    retry,
    undoLast,
    undoing: undoState.isLoading,
    dismiss: (name: string) => setDismissed((prev) => [...prev, name]),
    message: status,
    clearMessage: () => report(''),
    categories: data?.categories ?? [],
    loading: query.isLoading,
  };
}
