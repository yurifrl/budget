import { describe, expect, test } from 'bun:test';

import {
  canDeleteCategories,
  canDeleteGroup,
  categoryDeletePlan,
  deleteDestinationChoices,
  isBatchTarget,
  menuTargetIds,
  toggleChecked,
} from './planSelection';
import { budgetOf, cat, group, JUN } from './__fixtures__/plan.fixtures';
import type { Transaction } from './types';
import { newId } from '@shared/id';

const txn = (categoryId: string | null, splits?: (string | null)[]): Transaction => ({
  id: newId(),
  accountId: 'cash',
  date: '2026-06-10',
  payee: 'Mercado',
  categoryId,
  memo: '',
  outflow: 1000,
  inflow: 0,
  cleared: 'cleared',
  approved: true,
  repeat: 'never',
  repeatRuleId: null,
  upcoming: false,
  ...(splits
    ? { splits: splits.map((id) => ({ id: newId(), categoryId: id, memo: '', outflow: 1000, inflow: 0 })) }
    : {}),
});

describe('toggleChecked', () => {
  test('adds an unchecked row at the end, removes a checked one', () => {
    expect([...toggleChecked(new Set(['a']), 'b')]).toEqual(['a', 'b']);
    expect([...toggleChecked(new Set(['a', 'b']), 'a')]).toEqual(['b']);
  });

  test('returns a new set and leaves the input alone', () => {
    const prev = new Set(['a']);
    const next = toggleChecked(prev, 'a');
    expect(next).not.toBe(prev);
    expect([...prev]).toEqual(['a']);
    expect(next.size).toBe(0);
  });
});

describe('isBatchTarget / menuTargetIds', () => {
  test('two or more checked and the row among them: the whole selection, in check order', () => {
    const checked = new Set(['b', 'a', 'c']);
    expect(isBatchTarget(checked, 'a')).toBe(true);
    expect(menuTargetIds(checked, 'a')).toEqual(['b', 'a', 'c']);
  });

  test('a row outside the selection acts alone', () => {
    const checked = new Set(['a', 'b']);
    expect(isBatchTarget(checked, 'z')).toBe(false);
    expect(menuTargetIds(checked, 'z')).toEqual(['z']);
  });

  test('a single checked row is not a batch, nor is an empty selection', () => {
    expect(isBatchTarget(new Set(['a']), 'a')).toBe(false);
    expect(menuTargetIds(new Set(['a']), 'a')).toEqual(['a']);
    expect(menuTargetIds(new Set(), 'a')).toEqual(['a']);
  });
});

describe('categoryDeletePlan', () => {
  const budget = (transactions: Transaction[], assigned: Record<string, Record<number, number>> = {}) =>
    budgetOf({
      groups: [group('g1', 'Mes')],
      categories: [cat('a', 'g1'), cat('b', 'g1'), cat('c', 'g1')].map((c) => ({ ...c, assigned: assigned[c.id] ?? {} })),
      transactions,
    });

  test('nothing assigned and no transaction: delete at once, no dialog', () => {
    const plan = categoryDeletePlan(budget([]), ['a']);
    expect(plan).toEqual({ plain: ['a'], toRta: [], toDestination: [], dialog: null, rtaMoney: 0, transactions: 0 });
  });

  test('money alone (either sign, every month): the dialog says it returns to Ready to Assign', () => {
    const plan = categoryDeletePlan(budget([], { a: { [JUN]: 3000, 202607: -500 } }), ['a']);
    expect(plan.toRta).toEqual(['a']);
    expect(plan.dialog).toBe('rta');
    expect(plan.rtaMoney).toBe(2500);
  });

  test('a transaction names it: the destination dialog, and the rows are counted once', () => {
    const rows = [txn('a'), txn(null, ['a', 'b']), txn('b')];
    const plan = categoryDeletePlan(budget(rows, { a: { [JUN]: 100 } }), ['a']);
    expect(plan.toDestination).toEqual(['a']);
    expect(plan.dialog).toBe('destination');
    expect(plan.transactions).toBe(2);
  });

  test('a split transaction named only by a leg still counts as activity', () => {
    const plan = categoryDeletePlan(budget([txn(null, ['c'])]), ['c']);
    expect(plan.toDestination).toEqual(['c']);
    expect(plan.transactions).toBe(1);
  });

  test('a batch splits into the three cases; one destination covers every row', () => {
    const rows = [txn('a'), txn('a'), txn('c')];
    const plan = categoryDeletePlan(budget(rows, { b: { [JUN]: 700 } }), ['a', 'b', 'c']);
    expect(plan.toDestination).toEqual(['a', 'c']);
    expect(plan.toRta).toEqual(['b']);
    expect(plan.plain).toEqual([]);
    expect(plan.rtaMoney).toBe(700);
    expect(plan.dialog).toBe('destination');
    expect(plan.transactions).toBe(3);
  });

  test('ids the client cannot see are deleted plainly (the API decides)', () => {
    expect(categoryDeletePlan(budget([]), ['ghost']).plain).toEqual(['ghost']);
    expect(categoryDeletePlan(budget([]), []).dialog).toBeNull();
  });
});

// budget-zbqd archives instead of hiding, and the Archived page (`show:
// 'archived'`) keeps the row menu's Delete. So an archived category that still
// holds rows goes through budget-euff's destination dialog — and that dialog's
// picker must offer only what the API accepts as a destination: no archived
// row, no card's payment category, never the category being deleted.
describe('an archived category still deletes through the wizard', () => {
  const payments = { ...group('g-cc', 'Credit Card Payments'), isCreditCardPayments: true, categoryIds: ['pay'] };
  const b = budgetOf({
    groups: [group('g1', 'Mes'), payments],
    categories: [cat('arc', 'g1', { hidden: true }), cat('idle', 'g1', { hidden: true }), cat('live', 'g1'), cat('pay', 'g-cc')],
    transactions: [txn('arc')],
  });

  test('the plan for an archived category with rows is the destination dialog', () => {
    const plan = categoryDeletePlan(b, ['arc']);
    expect(plan.toDestination).toEqual(['arc']);
    expect(plan.dialog).toBe('destination');
    expect(plan.transactions).toBe(1);
  });

  test('its picker offers no archived category, no payment category, and not itself', () => {
    const ids = deleteDestinationChoices(b, categoryDeletePlan(b, ['arc'])).map((c) => c.id);
    expect(ids).toEqual(['live']);
  });
});

// A card's payment category carries the card's money; deleting it would strand
// that money on a deleted-category row (N5). The menu, the mobile sheet and the
// API all read this one rule.
describe('canDeleteCategories / canDeleteGroup', () => {
  const payments = { ...group('g-cc', 'Credit Card Payments'), isCreditCardPayments: true, categoryIds: ['pay'] };
  const b = budgetOf({ groups: [group('g1', 'Mes'), payments], categories: [cat('a', 'g1'), cat('pay', 'g-cc')] });

  test("a card's payment category is never deletable, alone or inside a batch", () => {
    expect(canDeleteCategories(b, ['pay'])).toBe(false);
    expect(canDeleteCategories(b, ['a', 'pay'])).toBe(false);
    expect(canDeleteCategories(b, ['a'])).toBe(true);
  });

  test('the payments group is never deletable; an ordinary group is', () => {
    expect(canDeleteGroup(b, 'g-cc')).toBe(false);
    expect(canDeleteGroup(b, 'g1')).toBe(true);
  });
});
