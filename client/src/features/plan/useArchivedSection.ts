/** The Plan grid's "archived categories" section: what it lists, its open state and Unarchive. */
import { useMemo, useState } from 'react';

import { useAppSelector } from '@/state/hooks';

import { useSetCategoryHiddenMutation } from '@/budget/data/api';
import type { ActivityMap, PersonFilter } from '@/domain/people';
import { archivedSections, sumArchivedRows, type ArchivedRow } from '@/domain/planSections';
import type { Budget } from '@/domain/types';
import type { BudgetMonth, FigureTotals } from '@/domain/zeroSum';
import { selectShowArchivedCategories } from '@/state/ui';

export interface ArchivedSectionState {
  /** Views menu toggle: whether the archived categories themselves are listed. */
  showArchivedRow: boolean;
  archivedOpen: boolean;
  toggleArchived: () => void;
  /** Every archived category the grid shows, in the page's own group order. */
  archivedRows: readonly ArchivedRow[];
  archivedTotals: FigureTotals;
  /** Put a category back on the plan. */
  unarchive: (categoryId: string) => void;
}

export function useArchivedSection(
  budget: Budget | undefined,
  budgetId: string | null,
  bm: BudgetMonth,
  person: PersonFilter,
  activity: ActivityMap | null,
): ArchivedSectionState {
  const [setCategoryHidden] = useSetCategoryHiddenMutation();
  const showArchivedRow = useAppSelector((s) => selectShowArchivedCategories(s));
  const [archivedOpen, setArchivedOpen] = useState(true);
  // The Archived page's sections, flattened: one rule for the rows the footer
  // lists and the total above them, so the two cannot disagree.
  const archivedRows = useMemo(
    () => (budget ? archivedSections(budget, bm, person, activity) : []).flatMap((s) => s.rows),
    [budget, bm, person, activity],
  );
  const archivedTotals = useMemo(() => sumArchivedRows(archivedRows), [archivedRows]);
  return {
    // The aggregate row is money on the page, so it renders regardless of the toggle.
    showArchivedRow,
    archivedOpen,
    toggleArchived: () => setArchivedOpen((o) => !o),
    archivedRows,
    archivedTotals,
    unarchive: (categoryId: string) => {
      if (budgetId) void setCategoryHidden({ budgetId, categoryId, hidden: false });
    },
  };
}
