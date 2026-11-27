/** The Plan grid's "hidden categories" section: what it lists, its open state and Restore. */
import { useMemo, useState } from 'react';

import { useAppSelector } from '@/state/hooks';

import { useSetCategoryHiddenMutation } from '@/budget/data/api';
import { activityFor, sumActivityFor, type ActivityMap, type PersonFilter } from '@/domain/people';
import { hiddenCategories } from '@/domain/planSections';
import type { Budget } from '@/domain/types';
import { sumFigures, type BudgetMonth } from '@/domain/zeroSum';
import { selectShowHiddenCategories } from '@/state/ui';

export function useHiddenSection(
  budget: Budget | undefined,
  budgetId: string | null,
  bm: BudgetMonth,
  person: PersonFilter,
  activity: ActivityMap | null,
) {
  const [setCategoryHidden] = useSetCategoryHiddenMutation();
  const showHiddenRow = useAppSelector((s) => selectShowHiddenCategories(s));
  const [hiddenOpen, setHiddenOpen] = useState(true);
  // One rule for who owns a hidden category (N3a): the same owner filter every
  // other row uses, so the section and the summary count the same money.
  const hiddenCats = useMemo(() => (budget ? hiddenCategories(budget, person) : []), [budget, person]);
  const hiddenTotals = useMemo(() => {
    const figures = sumFigures(bm, hiddenCats.map((c) => c.id));
    return { ...figures, activity: sumActivityFor(bm, hiddenCats, activity) };
  }, [hiddenCats, bm, activity]);
  /** One row per hidden category with the same three numbers a category row has. */
  const hiddenRows = useMemo(
    () =>
      hiddenCats.map((category) => ({
        category,
        ...sumFigures(bm, [category.id]),
        activity: activityFor(bm, category.id, activity),
      })),
    [hiddenCats, bm, activity],
  );
  return {
    /** Views menu toggle: whether the hidden categories themselves are listed.
     * The aggregate row is money on the page, so it renders regardless. */
    showHiddenRow,
    hiddenOpen,
    toggleHidden: () => setHiddenOpen((o) => !o),
    hiddenCats,
    hiddenRows,
    hiddenTotals,
    restore: (categoryId: string) => {
      if (budgetId) void setCategoryHidden({ budgetId, categoryId, hidden: false });
    },
  };
}

export type HiddenSection = ReturnType<typeof useHiddenSection>;
