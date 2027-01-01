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
  selectedClassifications,
  chooseCategory,
  classificationItems,
  isMerge,
  type Payment,
  type Queue,
} from './review.logic';
import { createItem } from './create.logic';
import { initialFilters, visiblePayees as visible } from './filters.logic';

const visiblePayees = (rows: Parameters<typeof visible>[0], source: string, search: string) =>
  visible(rows, { ...initialFilters, source }, search);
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
  const conflict = rows.find((x) => x.key === 'conflict')!;
  expect(manualGroup([rows[0], conflict])).toBeUndefined();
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
  const selectAll = (filter: string, search = '') => {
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
  expect(all.combined).toBeUndefined();
  expect(all.overLimit).toBe(true);
  // Saved payees (Apple, Bakery) have nothing left to create.
  expect(all.creatable).toHaveLength(103);
  expect(selectAll('jev').selected.map((r) => r.draft.name)).toEqual(['Amazon', 'Bakery']);
  expect(selectAll('jev', 'ebn').creatable).toEqual(all.selected.slice(0, 1));
  expect(selectAll('user').selected.map((r) => r.draft.name)).toEqual(['Apple']);
  expect(selectAll('auto', 'shop').selected).toHaveLength(101);
  expect(selectAll('auto', 'shop').combined).toBeUndefined();
  expect(selectAll('auto', 'shop 6').combined?.members).toContain('Shop 69');
  expect(selectAll('all', 'Empty').selected).toEqual([]);
});

test('a range across sections creates each new payee apart, or merges suggestions and payees in list order', () => {
  const rows = visiblePayees(payeeRows(queue, {}, [], 0.8), 'all', '').filter(isSelectablePayee);
  const order = rows.map(({ key }) => ({ id: key }));
  const initial = toggleId(new Set(), rows[2].key);
  const range = selectRange(initial, order, rows[2].key, rows[0].key);
  const all = payeeSelection(rows, range);
  expect(all.selected).toEqual(rows);
  expect(all.creatable.map((r) => r.draft.name)).toEqual(['Amazon', 'Baciodilatte']);
  expect(all.combined).toMatchObject({
    name: 'Amazon',
    members: [...members, 'Apple', 'Baciodilatte'],
    payee_names: [...members, 'Apple', 'Baciodilatte'],
    rules: [...members, 'Apple', 'Baciodilatte'].map(exact),
  });
  const manual = payeeSelection(rows, toggleId(range, rows[0].key));
  expect(manual.combined?.payee_names).toEqual(['Apple', 'Baciodilatte']);
  const one = payeeSelection(rows.slice(0, 1), range);
  expect(one.selected).toEqual([rows[0]]);
  expect(one.combined).toBeUndefined();
  expect(one.overLimit).toBe(false);
});

test('a merge draft replaces the suggestion it joined and can be created in turn', () => {
  const rows = payeeRows(queue, {}, [], 0.8);
  const draft = manualGroup([rows[0], rows[2]])!;
  const next = payeeRows(queue, { 'draft:1': { ...draft, source: 'user' } }, [], 0.8);
  expect(next.map((r) => r.draft.name)).toEqual(['Amazon', 'Apple']);
  expect(next[0]).toMatchObject({ key: 'draft:1', ready: true, count: 69, created: false });
  expect(isMerge(next[0].draft)).toBe(true);
  expect(payeeSelection(next, new Set(['draft:1'])).creatable).toHaveLength(1);
});

test('joining keeps a category all the choices agree on, and repeated rules only once', () => {
  const [amazonRow, apple, bacio] = payeeRows(queue, {}, [], 0.8);
  const choose = (row: typeof apple, chosen: string) => ({ ...row, draft: { ...row.draft, chosen } });
  expect(manualGroup([choose(apple, 'a'), bacio])?.chosen).toBe('a');
  expect(manualGroup([choose(apple, 'a'), choose(bacio, 'b')])?.chosen).toBeUndefined();
  const repeated = { ...bacio, draft: { ...bacio.draft, rules: [exact('Baciodilatte'), exact(members[0])] } };
  expect(manualGroup([amazonRow, repeated])?.rules).toHaveLength(members.length + 1);
});

test('a merge keeps owning the name of a member, so an edited rule does not clash with its own payee', () => {
  const [amazonRow, apple, bacio] = payeeRows(queue, {}, [], 0.8);
  expect(manualGroup([apple, bacio])?.owner).toBe('Apple');
  expect(manualGroup([amazonRow, apple])?.owner).toBeUndefined();
  const named = { ...amazon, name: members[0] };
  const [proposal] = payeeRows({ ...queue, suggestions: [named] }, {}, [], 0.8);
  expect(proposal.draft.owner).toBe(members[0]);
  expect(createItem(proposal).unique_name).toBe(false);
  expect(manualGroup([proposal, apple])?.owner).toBe(members[0]);
});

test('joining saved payees carries their stored rules for display, apart from the ones being sent', () => {
  const groups = queue.groups.map((g) => (g.name === 'Apple' ? { ...g, aliases: ['APPLE.COM/BILL'] } : g));
  const [, apple, bacio] = payeeRows({ ...queue, groups }, {}, [], 0.8);
  expect(manualGroup([apple, bacio])).toMatchObject({
    aliases: ['APPLE.COM/BILL'],
    rules: ['Apple', 'Baciodilatte'].map(exact),
  });
});

test('an auto payee can be created alone with its own rule, and only a new name has to be free', () => {
  const [row] = payeeRows({ ...queue, suggestions: [] }, {}, [], 0.8).filter((r) => r.draft.name === members[0]);
  expect(payeeSelection([row], new Set([row.key]))).toMatchObject({ creatable: [row], combined: undefined });
  expect(createItem(row)).toEqual({
    name: members[0],
    source: 'user',
    rules: [exact(members[0])],
    payee_names: [members[0]],
    members: [members[0]],
    include_categorized: false,
    unique_name: false,
  });
  const renamed = { ...row.draft, name: 'Marketplace', source: 'user' as const };
  const [draft] = payeeRows({ ...queue, suggestions: [] }, { [row.key]: renamed }, [], 0.8).filter(
    (r) => r.draft.name === 'Marketplace',
  );
  expect(isSelectablePayee(draft)).toBe(true);
  expect(draft).toMatchObject({ ready: false, created: false });
  expect(createItem(draft)).toMatchObject({ name: 'Marketplace', members: [members[0]], unique_name: true });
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

test('categorization skips fully categorized raw payees but a merge includes their full payment history', () => {
  const groups = queue.groups.map((g) => ({ ...g, pending_count: g.name === members[0] ? 2 : 0 }));
  const rows = payeeRows({ ...queue, groups }, {}, [], 0.8);
  expect(rows[0]).toMatchObject({ count: 68, pending: 2, ready: true, draft: { hasHistory: true } });
  expect(categorySelections(rows, 60).map((s) => s.name)).toEqual(['Amazon']);
  expect(categorySelections(rows, 60)[0].include_categorized).toBe(false);
  const raw = payeeRows({ ...queue, groups, suggestions: [] }, {}, [], 0.8);
  expect(raw).toHaveLength(1);
  expect(raw[0]).toMatchObject({ pending: 2, count: 9, draft: { name: members[0] } });
  expect(categorySelections(raw, 60)).toHaveLength(1);
});

test('a payee leaves every review filter once all of its payments have categories', () => {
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
  expect(rows.map(payeeSection)).toEqual(['ready', 'review', 'auto']);
  expect(categorySelections(rows, 4).map((s) => s.name)).not.toContain('Market');
  expect(visiblePayees(rows, 'auto', 'market')).toEqual([]);
  const completed = { ...queue, groups: queue.groups.map((g) => ({ ...g, pending_count: 0 })) };
  expect(payeeRows(completed, {}, [], 0.8)).toEqual([]);
  const draft = { name: '', rules: [exact('')] };
  expect(payeeRows(completed, { 'draft:1': draft, 'entry:2': draft }, [], 0.8).map((r) => r.key)).toEqual([
    'draft:1',
    'entry:2',
  ]);
});

test('bulk acceptance uses each visible category and only pending payments, without merging identities', () => {
  const shopping = queue.categories[0];
  const dining = { id: '22220000003', label: 'Dining' };
  const categories = [shopping, dining];
  const labels = new Map(categories.map(({ id, label }) => [id, label]));
  const groups = queue.groups.map((g) =>
    g.name === 'Apple' ? { ...g, default_category_id: dining.id, pending_count: 1 } : g,
  );
  const data = {
    ...queue,
    categories,
    groups,
    category_suggestions: [
      { ...amazon, category_id: shopping.id, category_confidence: 0.88 },
      {
        name: 'Apple',
        rules: [exact('Apple')],
        payee_names: ['Apple'],
        category_id: shopping.id,
        category_confidence: 0.99,
      },
    ],
  };
  const rows = payeeRows(data, {}, [], 0.8);
  const selection = selectedClassifications(rows, labels);
  expect(selection.blocked).toBeUndefined();
  expect(classificationItems(selection.entries)).toEqual([
    { payee_names: members, category_id: shopping.id, expected_count: 68 },
    { payee_names: ['Apple'], category_id: dining.id, expected_count: 1 },
  ]);
  // The sheet lists the rest too, to be given a category there.
  const above = selectedClassifications(payeeRows(data, {}, [], 0.9), labels).entries;
  expect(above.map((e) => e.name)).toEqual(['Amazon', 'Apple', 'Baciodilatte']);
  expect(classificationItems(above).map((i) => i.payee_names)).toEqual([['Apple']]);
  expect(classificationItems(selectedClassifications(visiblePayees(rows, 'auto', ''), labels).entries)).toEqual([]);
  const chosen = { ...rows[0].draft, chosen: dining.id };
  const edited = payeeRows(data, { 'ai:Amazon': chosen }, [], 0.8);
  expect(selectedClassifications(edited, labels).entries[0].item.category_id).toBe(dining.id);
  const hiddenChoice = selectedClassifications(edited, new Map([[shopping.id, shopping.label]])).entries;
  expect(classificationItems(hiddenChoice)).toEqual([]);
  const defaults = groups.map((g) => (g.name === members[0] ? { ...g, default_category_id: dining.id } : g));
  const proposal = payeeRows({ ...data, groups: defaults }, {}, [], 0.8)[0];
  expect(proposal.draft.category_id).toBe(dining.id);
  expect(proposal.draft.category_confidence).toBeUndefined();
  const saved = { 'ai:Amazon': rows[0].draft };
  expect(payeeRows(data, saved, [], 0.9)[0].draft.category_id).toBeUndefined();
  const hidden = payeeRows({ ...data, groups: defaults, categories: [shopping] }, saved, [], 0.8);
  expect(hidden[0].draft.category_id).toBe(shopping.id);
});

test('a rule can finish only some payees, and historical categories never become defaults', () => {
  const category = queue.categories[0];
  const groups = [
    {
      id: null,
      name: 'Matched',
      count: 5,
      pending_count: 0,
      default_category_id: category.id,
      source: 'user' as const,
    },
    { id: null, name: 'Other', count: 4, pending_count: 1, assigned_category_id: category.id },
  ];
  const rows = payeeRows({ ...queue, groups }, {}, [], 0.8);
  expect(rows.map((r) => r.draft.name)).toEqual(['Other']);
  expect(classificationItems(selectedClassifications(rows, new Map([[category.id, category.label]])).entries)).toEqual([]);
});

test('accept opens without any category, and is only blocked by what the sheet cannot solve', () => {
  const category = queue.categories[0];
  const labels = new Map([[category.id, category.label]]);
  const hint = { ...amazon, category_id: category.id, category_confidence: 0.75 };
  const data = { ...queue, category_suggestions: [hint] };
  // No suggestion at all, and one below the threshold: both wait for a choice in the sheet.
  for (const rows of [payeeRows(queue, {}, [], 0.8), payeeRows(data, {}, [], 0.8)]) {
    const { entries, blocked } = selectedClassifications(rows, labels);
    expect(blocked).toBeUndefined();
    expect(entries).toHaveLength(rows.length);
    expect(classificationItems(entries)).toEqual([]);
  }
  const [eligible] = payeeRows(data, {}, [], 0.75);
  expect(classificationItems(selectedClassifications([eligible], labels).entries)).toHaveLength(1);
  expect(selectedClassifications([eligible], labels, true).blocked).toBe('batch.acceptBusy');
  expect(selectedClassifications([eligible], new Map()).blocked).toBe('batch.noCategories');
  expect(selectedClassifications([{ ...eligible, pending: 0 }], labels).blocked).toBe('batch.noPending');
  expect(selectedClassifications([{ ...eligible, members: [] }], labels).blocked).toBe('batch.reviewIndividually');
});

test('a category picked in the accept sheet replaces the suggestion of that payee only', () => {
  const [shopping] = queue.categories;
  const dining = { id: '22220000003', label: 'Dining' };
  const data = {
    ...queue,
    categories: [shopping, dining],
    category_suggestions: [{ ...amazon, category_id: shopping.id, category_confidence: 0.88 }],
  };
  const labels = new Map(data.categories.map(({ id, label }) => [id, label]));
  const rows = payeeRows(data, {}, [], 0.8);
  const { entries } = selectedClassifications(rows, labels);
  expect(entries.map(({ name, confidence, chosen }) => [name, confidence, chosen])).toEqual([
    ['Amazon', 0.88, false],
    ['Apple', undefined, false],
    ['Baciodilatte', undefined, false],
  ]);
  const count = (list: typeof entries) => classificationItems(list).reduce((n, i) => n + i.expected_count, 0);
  expect(count(entries)).toBe(68);
  const changed = chooseCategory(entries, 'ai:Amazon', dining.id);
  expect(changed[0]).toMatchObject({ confidence: undefined, chosen: true });
  expect(changed.slice(1)).toEqual(entries.slice(1));
  expect(classificationItems(changed)).toEqual([{ payee_names: members, category_id: dining.id, expected_count: 68 }]);
  const filled = chooseCategory(changed, entries[1].key, shopping.id);
  expect(count(filled)).toBe(70);
  // Kept on the card, the choice comes back the next time the sheet opens.
  const saved = { 'ai:Amazon': { ...rows[0].draft, chosen: dining.id } };
  const again = selectedClassifications(payeeRows(data, saved, [], 0.8), labels).entries;
  expect(again.find((e) => e.key === 'ai:Amazon')).toEqual(changed[0]);
});
