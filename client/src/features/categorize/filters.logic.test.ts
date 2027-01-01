import { expect, test } from 'bun:test';
import { categoryPicks, initialFilters, PAYEE_FILTERS, visiblePayees, type FilterState } from './filters.logic';
import { t } from './i18n';
import { exact, payeeRows, type Queue } from './review.logic';

const food = { id: '22220000002', label: 'Food / Groceries' };
const hidden = '22220000009';
const cafe = { name: 'Cafe', members: ['Cafe A', 'Cafe B'], rules: ['Cafe A', 'Cafe B'].map(exact), category_id: null };
const queue: Queue = {
  categories: [food],
  run_id: null,
  status: null,
  suggestions: [cafe],
  category_suggestions: [{ ...cafe, category_id: food.id, category_confidence: 0.9 }],
  groups: [
    { id: null, name: 'Cafe A', count: 2 },
    { id: null, name: 'Cafe B', count: 3 },
    { id: null, name: 'Market', count: 4, default_category_id: food.id },
    { id: null, name: 'Old', count: 1, default_category_id: hidden },
    { id: null, name: 'Saved', count: 5, source: 'user' },
  ],
};
const rows = payeeRows(queue, {}, [], 0.8);
const names = (change: Partial<FilterState>, search = '') =>
  visiblePayees(rows, { ...initialFilters, ...change }, search).map((row) => row.draft.name);

test('every filter starts on an option that keeps all rows, and has a label for each option', () => {
  for (const filter of PAYEE_FILTERS) {
    const initial = filter.options.find((o) => o.value === filter.initial)!;
    expect('matches' in initial).toBe(false);
    expect(new Set(filter.options.map((o) => t(o.labelKey))).size).toBe(filter.options.length);
  }
  expect(names({})).toEqual(['Cafe', 'Saved', 'Market', 'Old']);
});

test('each filter narrows on its own and together with the others and the search', () => {
  expect(names({ source: 'auto' })).toEqual(['Market', 'Old']);
  expect(names({ source: 'user' })).toEqual(['Saved']);
  expect(names({ category: 'with' })).toEqual(['Cafe', 'Market']);
  expect(names({ category: 'without' })).toEqual(['Saved', 'Old']);
  expect(names({ type: 'merge' })).toEqual(['Cafe']);
  expect(names({ type: 'single' })).toEqual(['Saved', 'Market', 'Old']);
  expect(names({ source: 'auto', category: 'without' })).toEqual(['Old']);
  expect(names({ category: 'with' }, 'cafe b')).toEqual(['Cafe']);
  expect(names({ source: 'jev', type: 'single' })).toEqual([]);
});

test('the quick picks split the rows by the category each card shows', () => {
  const picks = categoryPicks(rows).map((pick) => pick.rows.map((row) => row.draft.name));
  expect(picks).toEqual([
    ['Cafe', 'Market'],
    ['Old', 'Saved'],
  ]);
  const chosen = payeeRows(queue, { old: { ...rows.find((r) => r.draft.name === 'Old')!.draft, chosen: food.id } }, [], 0.8);
  expect(categoryPicks(chosen)[0].rows.map((row) => row.draft.name)).toContain('Old');
});
