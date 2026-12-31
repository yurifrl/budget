import { test, expect } from 'bun:test';
import { selectRange, toggleAllVisible, toggleId } from '@/domain/rowSelection';
import {
  manualGroup,
  mergeRows,
  appendRule,
  exact,
  impact,
  categorySelections,
  isSelectablePayee,
  payeeRows,
  payeeSelection,
  payeeSection,
  visiblePayees,
  type PayeeFilter,
  type Payment,
  type Queue,
} from './review.logic';
test('a changed default only warns for different existing categories', () => {
  const rows = [{ category_id: null }, { category_id: 'travel' }, { category_id: 'tips' }] as Payment[];
  expect(impact(rows, 'travel')).toEqual({ fresh: 1, changes: [rows[2]], same: 1 });
});
test('adding the same text respects matching semantics and updates the weight once', () => {
  const r = exact('Uber Trip');
  expect(appendRule([r], { ...exact('UBER TRIP'), weight: 10 })).toEqual([{ ...r, weight: 10 }]);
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
    groups.map((g) => [g.name, { name: g.name, rules: [exact(g.name)], payee_names: [g.name] }]),
    groups,
  );
  expect(manualGroup(rows.slice(0, 1))).toBeUndefined();
  expect(manualGroup([rows[0], rows[0]])).toBeUndefined();
  expect(manualGroup(rows)?.rules.map((r) => r.condition)).toEqual(['Card One', 'Card Two']);
  expect(manualGroup(rows)?.payee_names).toEqual(['Card One', 'Card Two']);
});

const members = [
  'Amazon Marketplace',
  'Amazon Serviços de Var',
  'Amazon Digital',
  'Amazonprimebr',
  'EBN *AMAZON RETAIL',
];
const amazon = { name: 'Amazon', rules: members.map(exact), members, confidence: 0.95, category_id: null };
const queue: Queue = {
  categories: [{ id: '22220000002', label: 'Shopping' }],
  run_id: null,
  status: null,
  suggestions: [amazon],
  groups: [...members, 'Apple', 'Baciodilatte'].map((name, i) => ({
    name,
    id: null,
    count: [9, 8, 23, 17, 11, 2, 1][i],
    total: -(i + 1) * 1000,
    source: name === 'Apple' ? 'user' : 'auto',
  })),
};

test('one Jev entry replaces auto rows before filtering and can be found by a hidden alias', () => {
  const rows = payeeRows(queue, {}, [], 0.8);
  expect(rows.map((r) => r.draft.name)).toEqual(['Amazon', 'Apple', 'Baciodilatte']);
  expect(visiblePayees(rows, 'auto', 'amazon')).toHaveLength(0);
  expect(visiblePayees(rows, 'jev', 'ebn')).toEqual([rows[0]]);
  expect(visiblePayees(rows, 'user', '').map((r) => r.draft.name)).toEqual(['Apple']);
  expect(rows[0]).toMatchObject({ count: 68, amount: -15000, ready: true });
  expect(rows[0].draft.category_id).toBeUndefined();
  expect(payeeRows(queue, {}, ['Amazon'], 0.8)).toHaveLength(7);
  expect(payeeRows(queue, {}, [], 0.96)).toHaveLength(7);
});

test('select all uses the entire source and search result, including rows beyond Show more', () => {
  const groups = [
    ...queue.groups,
    { name: 'Bakery', id: null, source: 'jev' as const, count: 4 },
    { name: 'Empty', id: null, count: 0 },
    ...Array.from({ length: 101 }, (_, i) => ({ name: 'Shop ' + i, id: null, count: 1 })),
  ];
  const rows = payeeRows({ ...queue, groups }, {}, [], 0.8);
  const selectAll = (filter: PayeeFilter, search = '') => {
    const selectable = visiblePayees(rows, filter, search).filter(isSelectablePayee);
    const ids = toggleAllVisible(
      new Set(),
      selectable.map(({ key }) => ({ id: key })),
      false,
    );
    return payeeSelection(selectable, ids);
  };
  const all = selectAll('all');
  expect(all.selected).toHaveLength(105);
  expect(all.mixed).toBe(true);
  expect(all.combined).toBeUndefined();
  expect(selectAll('jev').selected.map((r) => r.draft.name)).toEqual(['Amazon', 'Bakery']);
  expect(selectAll('jev', 'ebn').proposals).toEqual(all.proposals);
  expect(selectAll('user').selected.map((r) => r.draft.name)).toEqual(['Apple']);
  expect(selectAll('auto', 'shop').payees).toHaveLength(101);
  expect(selectAll('auto', 'shop').combined).toBeUndefined();
  expect(selectAll('auto', 'shop 6').combined?.members).toContain('Shop 69');
  expect(selectAll('all', 'Empty').selected).toEqual([]);
});

test('a range across sections can be narrowed to proposals or to a manual group in list order', () => {
  const rows = visiblePayees(payeeRows(queue, {}, [], 0.8), 'all', '').filter(isSelectablePayee);
  const order = rows.map(({ key }) => ({ id: key }));
  const initial = toggleId(new Set(), rows[2].key);
  const range = selectRange(initial, order, rows[2].key, rows[0].key);
  const mixed = payeeSelection(rows, range);
  expect(mixed.selected).toEqual(rows);
  expect(mixed.proposals).toEqual([rows[0]]);
  expect(mixed.payees).toEqual(rows.slice(1));
  expect(mixed.combined).toBeUndefined();
  const manual = payeeSelection(rows, toggleId(range, rows[0].key));
  expect(manual.combined?.payee_names).toEqual(['Apple', 'Baciodilatte']);
  expect(payeeSelection(rows.slice(0, 1), range).selected).toEqual([rows[0]]);
});

test('a user proposal takes priority over a competing Jev merge without hiding the remaining aliases', () => {
  const manual = manualGroup(payeeRows({ ...queue, suggestions: [] }, {}, [], 0.8).slice(0, 2))!;
  const rows = payeeRows(queue, { manual }, [], 0.8);
  expect(rows.map((x) => x.key)).not.toContain('ai:Amazon');
  expect(rows[0].draft.source).toBe('user');
  expect(rows[0].count).toBe(17);
  expect(rows).toHaveLength(6);
  expect(visiblePayees(rows, 'auto', 'amazon')).toHaveLength(3);
});

test('a split only claims the exact subset it covers and cannot enter a batch', () => {
  const split = {
    name: 'Amazon delivery',
    rules: [exact('delivery')],
    source: 'user' as const,
    summary: { count: 2, amount: -400, members: [members[0]], memberCounts: { [members[0]]: 2 } },
    origin: { name: members[0], ids: ['one', 'two', 'three'] },
  };
  const rows = payeeRows({ ...queue, suggestions: [] }, { split }, [], 0.8);
  expect(rows[0].ready).toBe(false);
  expect(isSelectablePayee(rows[0])).toBe(false);
  expect(manualGroup(rows.slice(0, 2))).toBeUndefined();
  expect(rows.some((r) => r.draft.name === members[0])).toBe(true);
});

test('categories only target shown valid cards, stay separate from merging and disappear when the rules change', () => {
  const category_id = queue.categories[0].id;
  const data = { ...queue, category_suggestions: [{ ...amazon, category_id, category_confidence: 0.88 }] };
  const rows = payeeRows(data, {}, [], 0.8);
  expect(rows[0].draft).toMatchObject({ category_id, category_confidence: 0.88, confidence: 0.95, source: 'jev' });
  expect(categorySelections(rows, 1)).toEqual([{ name: amazon.name, rules: amazon.rules, include_categorized: false }]);
  expect(categorySelections(visiblePayees(rows, 'user', ''), 60).map((s) => s.name)).toEqual(['Apple']);
  expect(categorySelections(visiblePayees(rows, 'auto', 'amazon'), 60)).toEqual([]);
  expect(payeeRows(data, {}, [], 0.9)[0].draft.category_id).toBeUndefined();
  const changed = { ...amazon, rules: [exact('other')] };
  expect(payeeRows({ ...data, suggestions: [changed] }, {}, [], 0.8)[0].draft.category_id).toBeUndefined();
});

test('after confirmation a payee stays under its origin and old proposals cannot duplicate it', () => {
  const groups = [{ id: 'aaaa0000001', name: 'Amazon', source: 'jev' as const, aliases: members, count: 68 }];
  const rows = payeeRows({ ...queue, groups }, {}, [], 0.8);
  expect(rows).toHaveLength(1);
  expect(rows[0].ready).toBe(false);
  expect(visiblePayees(rows, 'jev', 'EBN')).toHaveLength(1);
});

test('adding a new alias to a saved payee previews its full identity and only categorizes pending payments', () => {
  const payee_names = ['Amazon', 'AMZN Delivery'];
  const proposal = { ...amazon, members: payee_names, payee_names, rules: payee_names.map(exact) };
  const groups = [
    { id: 'aaaa0000001', name: 'Amazon', source: 'jev' as const, count: 1, pending_count: 1 },
    { id: 'aaaa0000002', name: 'AMZN Delivery', source: 'auto' as const, count: 3, pending_count: 3 },
  ];
  const rows = payeeRows({ ...queue, suggestions: [proposal], groups }, {}, [], 0.8);
  expect(rows).toHaveLength(1);
  expect(rows[0].draft).toMatchObject({ payee_names, hasHistory: true });
  expect(categorySelections(rows, 1)[0]).toMatchObject({ payee_names, include_categorized: false });
});

test('categorization skips fully categorized raw payees but consolidation includes their full payment history', () => {
  const groups = queue.groups.map((g) => ({ ...g, pending_count: g.name === members[0] ? 2 : 0 }));
  const rows = payeeRows({ ...queue, groups }, {}, [], 0.8);
  expect(rows[0]).toMatchObject({ count: 68, pending: 2, ready: true, draft: { hasHistory: true } });
  expect(categorySelections(rows, 60).map((s) => s.name)).toEqual(['Amazon']);
  expect(categorySelections(rows, 60)[0].include_categorized).toBe(false);
  const raw = payeeRows({ ...queue, groups, suggestions: [] }, {}, [], 0.8);
  expect(raw).toHaveLength(groups.length);
  expect(categorySelections(raw, 60)).toHaveLength(1);
});

test('Auto rows are together after proposals and reviewed payees with totals, date and actual category', () => {
  const auto = {
    name: 'Market',
    count: 5,
    total: -54000,
    last_date: '2026-12-21',
    id: null,
    assigned_category_id: '22220000002',
    pending_count: 0,
    source: 'auto' as const,
  };
  const data = { ...queue, groups: [auto, ...queue.groups] };
  const rows = visiblePayees(payeeRows(data, {}, [], 0.8), 'all', '');
  expect(rows.map(payeeSection)).toEqual(['ready', 'review', 'auto', 'auto']);
  expect(rows[2]).toMatchObject({
    count: 5,
    amount: -54000,
    pending: 0,
    lastDate: auto.last_date,
    assignedCategory: auto.assigned_category_id,
  });
  expect(rows[2].draft.category_confidence).toBeUndefined();
  expect(categorySelections(rows, 4).map((s) => s.name)).not.toContain('Market');
  expect(visiblePayees(rows, 'auto', 'market')).toEqual([rows[2]]);
});
