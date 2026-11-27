/**
 * The money side of YNAB's case-3 delete (docs/ynab-plan-parity.md §2,
 * budget-euff): the server moves every transaction leg and the assigned money
 * to the destination and tombstones the category. This pins what that means in
 * the client's own engine — Ready to Assign identical in every month, the
 * destination absorbing exactly the source's figures, and no money landing in
 * the Uncategorized or Deleted categories rows.
 */
import { describe, expect, test } from 'bun:test';

import type { Budget, MonthKey } from './types';
import { computeBudgetMonth, DELETED_CATEGORIES_ID, UNCATEGORIZED_ID } from './zeroSum';
import { scenario } from './__fixtures__/zeroSum.fixtures';

const MONTHS: MonthKey[] = [202606, 202607];

/** Spend from `from`, then re-point the rows at `to` — the server's move, applied to the fixture. */
function moved(budget: Budget, from: string, to: string): Budget {
  const source = [...budget.categories, ...(budget.deletedCategories ?? [])].find((c) => c.id === from);
  return {
    ...budget,
    categories: budget.categories
      .filter((c) => c.id !== from)
      .map((c) => {
        if (c.id !== to) return c;
        const assigned = { ...c.assigned };
        for (const [month, cents] of Object.entries(source?.assigned ?? {})) {
          assigned[Number(month)] = (assigned[Number(month)] ?? 0) + cents;
        }
        return { ...c, assigned };
      }),
    deletedCategories: budget.deletedCategories?.filter((c) => c.id !== from),
    transactions: budget.transactions.map((t) => ({
      ...t,
      categoryId: t.categoryId === from ? to : t.categoryId,
      splits: t.splits?.map((s) => (s.categoryId === from ? { ...s, categoryId: to } : s)),
    })),
  };
}

describe('case 3: moving a category onto a destination keeps every number', () => {
  const before = scenario({ cash: ['Checking'], categories: ['Mercado', 'Feira'] })
    .inflow('Checking', null, 500_000, '2026-06-01')
    .spend('Checking', 'Mercado', 12_000, '2026-06-04')
    .spend('Checking', 'Feira', 5_000, '2026-06-05')
    .split('Checking', [{ categoryId: 'Mercado', cents: -3_000 }, { categoryId: 'Feira', cents: -2_000 }], '2026-06-06')
    .spend('Checking', 'Mercado', 7_000, '2026-07-02')
    .assign('Mercado', 202606, 20_000)
    .assign('Mercado', 202607, -1_000)
    .assign('Feira', 202606, 9_000)
    .build();

  const after = moved(before, 'Mercado', 'Feira');

  test('Ready to Assign is unchanged in every month', () => {
    for (const month of MONTHS) {
      expect(computeBudgetMonth(after, month).readyToAssign).toBe(computeBudgetMonth(before, month).readyToAssign);
    }
  });

  test('the destination ends with both categories’ activity, assigned and available', () => {
    for (const month of MONTHS) {
      const a = computeBudgetMonth(before, month);
      const b = computeBudgetMonth(after, month);
      const src = a.categories.Mercado;
      const dst = a.categories.Feira;
      expect(b.categories.Feira.activity).toBe(src.activity + dst.activity);
      expect(b.categories.Feira.assigned).toBe(src.assigned + dst.assigned);
      expect(b.categories.Feira.available).toBe(src.available + dst.available);
      expect(b.categories.Mercado).toBeUndefined();
    }
  });

  test('nothing lands on the Uncategorized or Deleted categories rows', () => {
    for (const month of MONTHS) {
      const b = computeBudgetMonth(after, month);
      expect(b.uncategorized.activity).toBe(0);
      expect(b.orphaned.activity).toBe(0);
      expect(b.uncategorized.available).toBe(0);
      expect(b.orphaned.available).toBe(0);
    }
  });
});

describe('the stranded shape: a row that still names a tombstoned category', () => {
  test('its money is what the Deleted categories row shows, and moving it empties that row', () => {
    const before = scenario({ cash: ['Checking'], categories: ['Mercado', 'Feira'] })
      .inflow('Checking', null, 100_000, '2026-06-01')
      .spend('Checking', 'Mercado', 12_000, '2026-06-04')
      .assign('Mercado', 202606, 20_000)
      .build();
    // The pre-budget-euff delete: the category is tombstoned, its rows stay put.
    const tombstoned: Budget = {
      ...before,
      categories: before.categories.filter((c) => c.id !== 'Mercado'),
      deletedCategories: before.categories.filter((c) => c.id === 'Mercado'),
    };
    expect(computeBudgetMonth(tombstoned, 202606).orphaned.activity).toBe(-12_000);
    expect(computeBudgetMonth(tombstoned, 202606).orphaned.assigned).toBe(20_000);

    const repaired = moved(tombstoned, 'Mercado', 'Feira');
    const bm = computeBudgetMonth({ ...repaired, deletedCategories: [] }, 202606);
    expect(bm.orphaned.activity).toBe(0);
    expect(bm.orphaned.assigned).toBe(0);
    expect(bm.categories.Feira.assigned).toBe(20_000);
    expect(bm.categories.Feira.activity).toBe(-12_000);
    // Sanity: the row ids the Plan keys on.
    expect(DELETED_CATEGORIES_ID).toBe('deleted-categories');
    expect(UNCATEGORIZED_ID).toBe('uncategorized');
  });
});
