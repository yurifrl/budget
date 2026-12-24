import { expect, test } from 'bun:test';
import { submitGroup } from './groups';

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

test('only consolidation requests can ask about two or more distinct selected payees', () => {
  const targeted = { budget_id, action: 'suggest' as const, payee_names: ['Amazon Digital', 'EBN Retail'] };
  expect(submitGroup.input.parse(targeted)).toEqual(targeted);
  for (const extra of [{ payee_names: ['One'] }, { payee_names: ['One', 'One'] }, { selection }, request])
    expect(submitGroup.input.safeParse({ ...targeted, ...extra }).success).toBe(false);
});
