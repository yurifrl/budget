import { expect, test } from 'bun:test';
import type { PayeeAdminRow } from '@/budget/data/rows';
import { payeeDirectory, type DirectoryFilter } from './directory.logic';

function payee(name: string, source: PayeeAdminRow['consolidated_source'] = null): PayeeAdminRow {
  return {
    id: name,
    name,
    consolidated_source: source,
    transfer_account_id: null,
    deleted: false,
    hidden: false,
    answer: null,
    rename_match_type: null,
    rename_condition: null,
    transaction_count: 2,
    last_used_date: null,
    inferred_category_id: null,
    inferred_category_name: null,
  };
}
const rows = [
  { ...payee('Amazon Prime'), answer: { kind: 'category' as const, category_id: 'shopping' } },
  payee('EBN Retail'),
  payee('Uber', 'jev'),
  payee('Apple', 'user'),
  { ...payee('My bank'), transfer_account_id: 'bank' },
];
const suggestion = {
  name: 'Amazon',
  members: ['Amazon Prime', 'EBN Retail'],
  confidence: 0.92,
  category_id: null,
  rules: [{ condition: 'Amazon Prime', match_type: 'is' as const }],
};
const data = {
  run_id: null,
  status: null,
  categories: [],
  suggestions: [suggestion],
  groups: rows.slice(0, 3).map(({ id, name }, i) => ({ id, name, count: 2, pending_count: i })),
};
const directory = (tab: DirectoryFilter, search = '', threshold = 0.8, dismissed: string[] = []) =>
  payeeDirectory(rows, data, new Set(), tab, search, threshold, dismissed);

test('Review is raw union pending, independent of category defaults, with one card per suggestion', () => {
  const review = directory('review');
  expect(review.pendingCount).toBe(3);
  expect(review.rawCount).toBe(2);
  expect(review.consolidatedCount).toBe(2);
  expect(review.proposals[0].members).toEqual(rows.slice(0, 2));
  expect(review.payees.map((p) => p.name)).toEqual(['Uber']);
  expect(review.transfers).toEqual([]);
  expect(directory('review', 'ebn').proposals.map((p) => p.name)).toEqual(['Amazon']);
  expect(directory('review', '', 0.95).payees.map((p) => p.name)).toEqual(['Uber', 'EBN Retail', 'Amazon Prime']);
  expect(directory('review', '', 0.8, ['Amazon']).payees).toHaveLength(3);
});

test('directory tabs always expose the original saved identities until confirmed', () => {
  expect(directory('raw').payees).toEqual(rows.slice(0, 2));
  expect(directory('consolidated').payees).toEqual(rows.slice(2, 4));
  expect(directory('all').payees).toEqual(rows.slice(0, 4));
  expect(directory('all').transfers).toEqual(rows.slice(4));
  for (const tab of ['raw', 'all', 'consolidated'] as const) expect(directory(tab).proposals).toEqual([]);
});

test('stale or overlapping proposals never conceal a second payee', () => {
  const result = payeeDirectory(
    rows,
    {
      ...data,
      suggestions: [
        suggestion,
        { ...suggestion, name: 'Other', members: ['Amazon Prime', 'Uber'] },
        { ...suggestion, name: 'Gone', members: ['Missing', 'Uber'] },
      ],
    },
    new Set(),
    'review',
    '',
    0.8,
    [],
  );
  expect(result.proposals).toHaveLength(1);
  expect(result.payees.map((p) => p.name)).toEqual(['Uber']);
});

test('a targeted proposal can include a fully categorized consolidated identity and a raw one', () => {
  const result = payeeDirectory(
    rows,
    {
      ...data,
      suggestions: [
        { ...suggestion, name: 'Apple', members: ['Apple', 'Amazon Prime'], payee_names: ['Apple', 'Amazon Prime'] },
      ],
    },
    new Set(),
    'review',
    '',
    0.8,
    [],
  );
  expect(result.proposals[0]).toMatchObject({ name: 'Apple', ready: true, count: 4, rules: suggestion.rules });
  expect(result.proposals[0].members).toEqual([rows[3], rows[0]]);
  expect(result.proposals[0].payee_names).toEqual(['Apple', 'Amazon Prime']);
  expect(result.payees.map((p) => p.name)).toEqual(['Uber', 'EBN Retail']);
});

test('different existing answers require review and are never eligible for select all', () => {
  const changed = rows.map((row) =>
    row.id === 'EBN Retail' ? { ...row, answer: { kind: 'category' as const, category_id: 'gifts' } } : row,
  );
  const review = payeeDirectory(changed, data, new Set(), 'review', '', 0.8, []);
  expect(review.proposals[0].ready).toBe(false);
});
