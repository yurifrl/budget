import { test, expect } from 'bun:test';
import { manualGroup, mergeRows, appendRule, exact, impact, metadataFields, type Payment } from './review.logic';
test('a changed default only warns for different existing categories', () => {
  const rows = [{ category_id: null }, { category_id: 'travel' }, { category_id: 'tips' }] as Payment[];
  expect(impact(rows, 'travel')).toEqual({ fresh: 1, changes: [rows[2]], same: 1 });
});
test('adding the same text respects matching semantics and updates the weight once', () => {
  const r = exact('Uber Trip');
  expect(appendRule([r], { ...exact('UBER TRIP'), weight: 10 })).toEqual([{ ...r, weight: 10 }]);
});
test('metadata preserves identifiers, nested array paths, and typed literals', () => {
  expect(metadataFields({ receiver: [{ id: '0042', active: false, amount: 32 }] })).toEqual([
    { path: '.receiver[0].id', literal: '"0042"' },
    { path: '.receiver[0].active', literal: 'false' },
    { path: '.receiver[0].amount', literal: '32' },
  ]);
});

test('only disjoint proposals with a consistent default go above the separator', () => {
  const groups = ['Uber Trip', 'Uber Tips', 'A', 'B', 'C'].map((name) => ({
    name,
    id: null,
    count: 3,
    default_category_id: name === 'A' ? '1' : name === 'B' ? '2' : null,
  }));
  const draft = (name: string, members: string[]) => ({ name, members, rules: members.map(exact) });
  const rows = mergeRows(
    [
      ['one', draft('C', ['C'])],
      ['conflict', draft('AB', ['A', 'B'])],
      ['jev', { ...draft('Uber', ['Uber Trip', 'Uber Tips']), ai: true }],
      ['overlap', draft('Other', ['Uber Trip', 'C'])],
      ['missing', draft('Partial', ['C', 'Gone'])],
    ],
    groups,
  );
  expect(rows.filter((x) => x.ready).map((x) => x.key)).toEqual(['jev']);
  expect(rows[0].count).toBe(6);
  expect(manualGroup(rows.slice(0, 2))).toBeUndefined();
});
test('manual selection creates a reviewable group and requires two distinct source rows', () => {
  const groups = ['Card One', 'Card Two'].map((name) => ({ id: null, name, count: 1 }));
  const rows = mergeRows(
    groups.map((g) => [g.name, { name: g.name, rules: [exact(g.name)] }]),
    groups,
  );
  expect(manualGroup(rows.slice(0, 1))).toBeUndefined();
  expect(manualGroup(rows)?.rules.map((r) => r.condition)).toEqual(['Card One', 'Card Two']);
});
