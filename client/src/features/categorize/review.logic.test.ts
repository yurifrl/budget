import { test, expect } from 'bun:test';
import { appendRule, exact, impact, metadataFields, type Payment } from './review.logic';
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
