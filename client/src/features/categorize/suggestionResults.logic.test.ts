import { expect, test } from 'bun:test';
import { t } from './i18n';
import { exact, type Queue } from './review.logic';
import { suggestionResult } from './suggestionResults.logic';

const budget_id = '22220000001';
const members = ['Cafe A', 'Cafe B'];
const cafe = { name: 'Cafe', members, rules: members.map(exact), category_id: null, confidence: 0.91 };
const selection = { name: 'Market', rules: [exact('Market')], payee_names: ['Market'] };
const category = { id: '22220000002', label: 'Food / Groceries' };
const hint = { ...selection, category_id: category.id, category_confidence: 0.95 };
const request = { budget_id, action: 'suggest_categories' as const, selections: [selection] };
const queue: Queue = {
  groups: [],
  categories: [category],
  suggestions: [cafe],
  category_suggestions: [hint],
  status: 'succeeded',
  run_id: '22220000003',
};

test('a single category result shows the actual category and confidence', () => {
  expect(suggestionResult(request, queue, 0.8)).toEqual({
    count: 1,
    text: t('jev.single', { label: category.label, confidence: '95%' }),
  });
});

test('a previous category for a different rule does not mask an empty result', () => {
  const old = { ...hint, rules: [exact('Different')] };
  expect(suggestionResult(request, { ...queue, category_suggestions: [old] }, 0.8)).toEqual({
    count: 0,
    text: t('jev.noCategories'),
  });
});

test('a targeted request ignores existing proposals for other payees', () => {
  const result = suggestionResult({ budget_id, action: 'suggest', payee_names: ['Cafe A', 'Bakery'] }, queue, 0.8);
  expect(result).toEqual({ count: 0, text: t('jev.noConsolidations') });
  expect(suggestionResult({ budget_id, action: 'suggest', payee_names: members }, queue, 0.8).count).toBe(1);
});

test('Jev explains the threshold instead of showing an empty list without context', () => {
  const result = suggestionResult({ budget_id, action: 'suggest' }, queue, 0.95);
  expect(result).toEqual({ count: 0, text: t('jev.below', { best: '91%', threshold: '95%' }) });
  expect(suggestionResult(request, queue, 0.99).text).toBe(t('jev.below', { best: '95%', threshold: '99%' }));
  expect(suggestionResult({ budget_id, action: 'suggest' }, queue, 0.91).count).toBe(1);
});
