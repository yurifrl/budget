import { expect, test } from 'bun:test';
import { previewClassifications, submitGroup } from './groups';

const budget_id = 'aaaa0000001';
const selection = { name: 'Amazon', rules: [{ match_type: 'is', condition: 'Amazonprimebr' }] };
const request = { budget_id, action: 'suggest_categories', selections: [selection] };
test('Jev only suggests categories for an explicit nonempty list', () => {
  const parsed = submitGroup.input.parse(request);
  expect(parsed.selections?.[0]?.include_categorized).toBe(false);
  for (const extra of [
    { selections: [] },
    { selections: undefined },
    { selection },
    { action: 'suggest' },
    { action: 'apply' },
    { action: 'merge' },
  ])
    expect(submitGroup.input.safeParse({ ...request, ...extra }).success).toBe(false);
});
test('merge suggestions accept no category and the previous single-payee path still works', () => {
  const input = { budget_id, action: 'suggest' } as const;
  expect(submitGroup.input.parse(input)).toEqual(input);
  expect(submitGroup.input.parse({ ...input, selection }).selection?.name).toBe('Amazon');
});

test('only merge requests can ask about two or more distinct selected payees', () => {
  const targeted = { budget_id, action: 'suggest' as const, payee_names: ['Amazon Digital', 'EBN Retail'] };
  expect(submitGroup.input.parse(targeted)).toEqual(targeted);
  for (const extra of [{ payee_names: ['One'] }, { payee_names: ['One', 'One'] }, { selection }, request])
    expect(submitGroup.input.safeParse({ ...targeted, ...extra }).success).toBe(false);
});

test('classification batches require exact payees, pending counts and an exclusive reviewed apply request', () => {
  const item = { payee_names: ['Amazonprimebr'], category_id: 'aaaa0000002', expected_count: 2 };
  const input = { budget_id, classifications: [item] };
  expect(previewClassifications.input.parse(input)).toEqual(input);
  for (const extra of [
    { payee_names: undefined }, { payee_names: [] }, { payee_names: ['A', 'A'] },
    { expected_count: 0 }, { expected_count: 1.5 }, { include_categorized: true }, selection,
  ]) {
    expect(previewClassifications.input.safeParse({ ...input, classifications: [{ ...item, ...extra }] }).success).toBe(false);
  }
  const revision = 'a'.repeat(64);
  const batch = { ...input, revision, action: 'apply' as const };
  expect(submitGroup.input.parse(batch)).toEqual(batch);
  for (const extra of [
    { action: 'suggest' }, { action: 'merge' }, { action: 'suggest_categories' }, { selection }, { selections: [selection] },
    { revision: undefined }, { classifications: [] }, { payee_names: ['A', 'B'] },
    { draft: { ...selection, revision, category_id: item.category_id } },
    { merges: [{ ...selection, members: ['A', 'B'] }] },
  ]) {
    expect(submitGroup.input.safeParse({ ...batch, ...extra }).success).toBe(false);
  }
});

test('a batch can create payees from a single name or several, and only a reviewed item resolves a conflict', () => {
  const single = { ...selection, members: ['Amazonprimebr'], unique_name: true };
  const merge = (...merges: object[]) => submitGroup.input.safeParse({ budget_id, action: 'merge', merges });
  expect(merge(single, { ...single, name: 'Uber', members: ['Uber Trip', 'Uber Eats'] }).data?.merges).toMatchObject([
    { members: ['Amazonprimebr'], unique_name: true },
    { members: ['Uber Trip', 'Uber Eats'] },
  ]);
  expect(merge({ ...single, members: [] }).success).toBe(false);
  expect(merge({ ...single, resolve_default: 'aaaa0000002' }).success).toBe(false);
  expect(merge({ ...single, category_id: 'aaaa0000002' }).success).toBe(false);
  const reviewed = { ...single, revision: 'a'.repeat(64), resolve_default: 'aaaa0000002', category_id: 'aaaa0000002' };
  expect(merge(reviewed).success).toBe(true);
  expect(merge(reviewed, single).success).toBe(false);
});
