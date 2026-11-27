import { describe, expect, test } from 'bun:test';

import {
  activityFor,
  categoriesForPerson,
  monthTotalsForPerson,
  PERSON_ALL,
  PERSON_SHARED,
  sumActivityFor,
} from './people';
import { ACCOUNT_ALL, ACCOUNT_NONE } from './accountFilter';
import {
  ADD_SENTINEL,
  archivedCategories,
  archivedLine,
  buildPlanSections,
  dropRowOrder,
  footerMoneyRows,
  planItemKey,
  planMoneyRows,
  planTotals,
  uncategorizedRow,
  type PlanSection,
  type PlanSectionsInput,
} from './planSections';
import { categoryFigures, sumFigures, type BudgetMonth } from './zeroSum';
import { budgetOf, cat, group, JUN, month } from './__fixtures__/plan.fixtures';

const budget = budgetOf({
  groups: [group('g1'), group('g2'), group('g3')],
  categories: [
    cat('a', 'g1'),
    cat('b', 'g1', { bundleId: 'bu' }),
    cat('c', 'g1', { bundleId: 'bu', userId: 'ana' }),
    cat('h', 'g1', { hidden: true }),
    cat('d', 'g2', { userId: 'ana' }),
  ],
  bundles: [{ id: 'bu', groupId: 'g1', name: 'Bundle' }],
});
const bm = month({ a: { available: 500 }, b: { assigned: 100, activity: -30, available: 70 }, c: { assigned: 5, activity: -2, available: 3 } });

const build = (over: Partial<PlanSectionsInput> = {}) =>
  buildPlanSections({
    budget,
    bm,
    filter: 'all',
    person: PERSON_ALL,
    activity: null,
    collapsed: {},
    expandedBundles: {},
    addCatGroup: null,
    addCatBundle: null,
    ...over,
  });
const keys = (sections: readonly PlanSection[]) =>
  sections.map((s) => [s.group.id, s.data.map(planItemKey)] as const);
/** A month whose uncategorized row holds `cash` + `credit` over `count` transactions. */
const uncatMonth = (cash: number, credit: number, count: number) => ({
  uncategorized: {
    activity: -(cash + credit),
    available: -(cash + credit),
    cashOverspend: cash,
    creditOverspend: credit,
  },
  breakdown: { count, cash, credit, cards: [], sweep: cash },
});

describe('buildPlanSections', () => {
  test('groups in budget order; hidden categories left out; a bundle sits at its first child, collapsed', () => {
    expect(keys(build())).toEqual([
      ['g1', ['a', 'bundle:bu']],
      ['g2', ['d']],
      ['g3', []],
    ]);
  });

  test('a bundle row carries its children and their summed figures', () => {
    const row = build()[0].data[1];
    expect(row).toMatchObject({
      kind: 'bundle',
      bundle: { id: 'bu' },
      sums: { assigned: 105, activity: -32, available: 73 },
    });
    expect((row as { children: { id: string }[] }).children.map((c) => c.id)).toEqual(['b', 'c']);
  });

  test('an expanded bundle lists its children right after it', () => {
    expect(keys(build({ expandedBundles: { bu: true } }))[0][1]).toEqual(['a', 'bundle:bu', 'b', 'c']);
  });

  test('bundle activity uses the per-person map when one is given', () => {
    const row = build({ person: 'ana', activity: { b: { 202606: -7 } } })[0].data[1];
    expect(row).toMatchObject({ sums: { activity: -7 } });
  });

  test('a collapsed group has no rows but keeps its header while it holds categories', () => {
    const out = build({ collapsed: { g1: true, g3: true } });
    expect(keys(out)).toEqual([
      ['g1', []],
      ['g2', ['d']],
    ]);
    expect(out[0].hasCats).toBe(true);
  });

  test('an empty group shows on All + Everyone only while expanded', () => {
    expect(build().map((s) => s.group.id)).toContain('g3');
    expect(build({ collapsed: { g3: true } }).map((s) => s.group.id)).not.toContain('g3');
    expect(build({ filter: 'money-available' }).map((s) => s.group.id)).toEqual(['g1']);
  });

  test("a group whose categories are all archived leaves the plan; the Archived page keeps it; a group with none stays", () => {
    const b = budgetOf({
      groups: [group('all-archived'), group('empty'), group('mixed')],
      categories: [
        cat('gone', 'all-archived', { hidden: true }),
        cat('kept', 'mixed'),
        cat('old', 'mixed', { hidden: true }),
      ],
    });
    // Plan: the all-archived group has no header left to sit over nothing; the
    // empty group keeps its header so ＋ add category has somewhere to land.
    expect(build({ budget: b }).map((s) => s.group.id)).toEqual(['empty', 'mixed']);
    expect(keys(build({ budget: b }))[1]).toEqual(['mixed', ['kept']]);
    // The Archived page is where that group (and both archived rows) live.
    expect(build({ budget: b, show: 'archived' }).map((s) => s.group.id)).toEqual(['all-archived', 'mixed']);
    expect(keys(build({ budget: b, show: 'archived' })).flatMap(([, rows]) => rows)).toEqual(['gone', 'old']);
  });

  test('a filter drops non-matching rows and the groups left empty', () => {
    expect(keys(build({ filter: 'money-available' }))).toEqual([['g1', ['a', 'bundle:bu']]]);
    expect(build({ filter: 'snoozed' })).toEqual([]);
  });

  test('a filter with a collapsed group: the header is dropped (only All keeps collapsed headers for Everyone)', () => {
    expect(build({ filter: 'money-available', collapsed: { g1: true } })).toEqual([]);
  });

  test('a member sees their own plus Shared categories; empty groups go away', () => {
    expect(keys(build({ person: 'ana', expandedBundles: { bu: true } }))).toEqual([
      ['g1', ['a', 'bundle:bu', 'b', 'c']],
      ['g2', ['d']],
    ]);
  });

  test('Shared sees only unowned categories; a collapsed group with visible ones keeps its header under any filter', () => {
    expect(keys(build({ person: PERSON_SHARED, expandedBundles: { bu: true } }))).toEqual([['g1', ['a', 'bundle:bu', 'b']]]);
    expect(keys(build({ person: PERSON_SHARED, filter: 'money-available', collapsed: { g1: true } }))).toEqual([['g1', []]]);
  });

  test('the add row goes last in its group, opens a collapsed group and marks an empty one as having rows', () => {
    expect(keys(build({ addCatGroup: 'g1', collapsed: { g1: true } }))[0][1]).toEqual(['a', 'bundle:bu', ADD_SENTINEL]);
    const g3 = build({ addCatGroup: 'g3', filter: 'snoozed' });
    expect(keys(g3)).toEqual([['g3', [ADD_SENTINEL]]]);
    expect(g3[0].hasCats).toBe(true);
  });

  test('"add category here" puts the add row right under its bundle (after the children when expanded)', () => {
    expect(keys(build({ addCatGroup: 'g1', addCatBundle: 'bu' }))[0][1]).toEqual(['a', 'bundle:bu', ADD_SENTINEL]);
    expect(keys(build({ addCatGroup: 'g1', addCatBundle: 'bu', expandedBundles: { bu: true } }))[0][1]).toEqual([
      'a',
      'bundle:bu',
      'b',
      'c',
      ADD_SENTINEL,
    ]);
  });

  test('an add row aimed at a bundle that is not shown adds no row, but the group still counts as having rows', () => {
    const out = build({ addCatGroup: 'g2', addCatBundle: 'bu' });
    expect(keys(out)[1]).toEqual(['g2', ['d']]);
    expect(out[1].hasCats).toBe(true);
  });

  test('a bundle id set without its group adds nothing', () => {
    expect(keys(build({ addCatBundle: 'bu' }))[0][1]).toEqual(['a', 'bundle:bu']);
  });
});

describe('planItemKey / dropRowOrder', () => {
  test('keys: sentinel, bundle:<id>, category id', () => {
    const [g1] = build({ addCatGroup: 'g1', expandedBundles: { bu: true } });
    expect(g1.data.map(planItemKey)).toEqual(['a', 'bundle:bu', 'b', 'c', ADD_SENTINEL]);
  });

  test('drop order spans every section in display order and skips the add row', () => {
    expect(dropRowOrder(build({ addCatGroup: 'g1', expandedBundles: { bu: true } }))).toEqual(['a', 'bundle:bu', 'b', 'c', 'd']);
    expect(dropRowOrder([])).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// budget-vyk0 (review round 2, item 7): the rows the footer adds for money with
// no category row of its own carry all three columns, and the month summary
// equals the sum of every row the page renders.
// ---------------------------------------------------------------------------

describe('planMoneyRows / planTotals', () => {
  const card = {
    id: 'a-card',
    name: 'Card',
    type: 'credit' as const,
    group: 'CREDIT' as const,
    onBudget: true,
    clearedBalance: -50_00,
    unclearedBalance: 0,
    settledBalance: -50_00,
    lastReconciledAt: null,
    userId: null,
  };

  test('the Uncategorized row shows activity and available, and no assigned column', () => {
    const b = budgetOf({ groups: [group('g1')], categories: [cat('a', 'g1')] });
    const bm = month({ a: { assigned: 100_00, activity: -30_00, available: 70_00 } }, JUN, uncatMonth(40_00, 0, 2));
    const rows = planMoneyRows(b, bm);
    const uncat = rows.find((r) => r.id === 'uncategorized')!;
    expect(uncat).toMatchObject({ assigned: null, activity: -40_00, available: -40_00 });
  });

  test('the Deleted-categories row shows all three columns, not only Available', () => {
    const b = budgetOf({ groups: [group('g1')], categories: [cat('a', 'g1')] });
    const bm = month({}, JUN, { orphaned: { assigned: 20_000, activity: -15_000, available: 5_000 } });
    const row = planMoneyRows(b, bm).find((r) => r.id === 'deleted-categories')!;
    expect(row).toMatchObject({ assigned: 20_000, activity: -15_000, available: 5_000 });
  });

  test('a card with no payment category shows its envelope with all three columns', () => {
    const b = budgetOf({ groups: [group('g1')], categories: [cat('a', 'g1')], accounts: [card] });
    const bm = {
      ...month({}, JUN),
      payments: {
        'card:a-card': {
          accountId: 'a-card',
          assigned: 30_00,
          funded: 50_00,
          payments: 20_00,
          available: 60_00,
          debt: 50_00,
          underfunded: 0,
        },
      },
    } as BudgetMonth;
    const row = planMoneyRows(b, bm).find((r) => r.id === 'card:a-card')!;
    expect(row).toMatchObject({ assigned: 30_00, activity: 30_00, available: 60_00 });
  });

  test('a payment envelope whose category row is gone still gets a row, named after its card', () => {
    // Data deleted before the API refused to delete a card's payment category:
    // the row is gone, so the card's money would fall off the page. The money
    // row carries it, under the card's name.
    const b = budgetOf({ groups: [group('g1')], categories: [cat('a', 'g1')], accounts: [card] });
    const bm = {
      ...month({}, JUN),
      payments: {
        pay: {
          accountId: 'a-card',
          assigned: 60_00,
          funded: 50_00,
          payments: 0,
          available: 110_00,
          debt: 50_00,
          underfunded: 0,
        },
      },
    } as BudgetMonth;
    const row = planMoneyRows(b, bm).find((r) => r.id === 'pay')!;
    expect(row).toMatchObject({ name: 'Card', assigned: 60_00, activity: 50_00, available: 110_00 });
    expect(planTotals(b, bm, PERSON_ALL, null).available).toBe(110_00);
  });

  test('planTotals equals the sum of every rendered row, money rows included', () => {
    const b = budgetOf({ groups: [group('g1')], categories: [cat('a', 'g1')] });
    const bm = month({ a: { assigned: 100_00, activity: -30_00, available: 70_00 } }, JUN, {
      ...uncatMonth(40_00, 0, 2),
      orphaned: { assigned: 20_000, activity: -15_000, available: 5_000 },
    });
    const totals = planTotals(b, bm, PERSON_ALL, null);
    // a: 100 / -30 / 70 · deleted: 20.000 / -15.000 / 5.000 · uncategorized: - / -40 / -40
    expect(totals).toEqual({
      assigned: 100_00 + 20_000,
      activity: -30_00 - 15_000 - 40_00,
      available: 70_00 + 5_000 - 40_00,
    });
  });
});

// ---------------------------------------------------------------------------
// budget-vzyx: the "Uncategorized Transactions" row is the page's FIRST row
// (YNAB parity §3) and links to Categorize, so it leaves the footer's rows.
// ---------------------------------------------------------------------------

describe('uncategorizedRow / footerMoneyRows', () => {
  const b = budgetOf({ groups: [group('g1')], categories: [cat('a', 'g1')] });

  test('a month with no uncategorized money has no first row', () => {
    expect(uncategorizedRow(month({}, JUN))).toBeNull();
  });

  test('uncategorized spending gives the first row its activity and available, never an Assigned', () => {
    const bm = month({}, JUN, uncatMonth(40_00, 0, 2));
    expect(uncategorizedRow(bm)).toEqual({
      id: 'uncategorized',
      name: null,
      assigned: null,
      activity: -40_00,
      available: -40_00,
    });
  });

  test('the footer keeps every money row except the first one; the totals keep it', () => {
    const bm = month({}, JUN, {
      ...uncatMonth(40_00, 0, 2),
      orphaned: { assigned: 20_000, activity: -15_000, available: 5_000 },
    });
    expect(footerMoneyRows(b, bm).map((r) => r.id)).toEqual(['deleted-categories']);
    expect(planMoneyRows(b, bm).map((r) => r.id)).toEqual(['uncategorized', 'deleted-categories']);
    expect(planTotals(b, bm, PERSON_ALL, null)).toEqual({
      assigned: 20_000,
      activity: -40_00 - 15_000,
      available: -40_00 + 5_000,
    });
  });
});

// ---------------------------------------------------------------------------
// N3: the page's rows and the month summary must agree, one rule each.
// ---------------------------------------------------------------------------

describe('the archived section and the summary (N3)', () => {
  const b = budgetOf({
    groups: [group('g1')],
    categories: [
      cat('shown', 'g1'),
      cat('mine', 'g1', { hidden: true }),
      cat('theirs', 'g1', { hidden: true, userId: 'u2' }),
      cat('shared', 'g1', { hidden: true }),
    ],
  });
  const bm = month({
    shown: { assigned: 100_00, activity: -30_00, available: 70_00 },
    mine: { assigned: 40_00, activity: -15_00, available: 25_00 },
    theirs: { activity: -7_00, available: -7_00 },
    shared: { available: 12_00 },
  });

  test('the archived section lists the person-filtered archived categories', () => {
    expect(archivedCategories(b, PERSON_ALL).map((c) => c.id)).toEqual(['mine', 'theirs', 'shared']);
    expect(archivedCategories(b, 'u1').map((c) => c.id)).toEqual(['mine', 'shared']);
    expect(archivedCategories(b, PERSON_SHARED).map((c) => c.id)).toEqual(['mine', 'shared']);
  });

  test('the summary counts hidden money whether or not the section is expanded', () => {
    // Everyone: shown + every hidden category.
    expect(planTotals(b, bm, PERSON_ALL, null)).toEqual({
      assigned: 140_00,
      activity: -52_00,
      available: 100_00,
    });
  });

  test("a person's summary is exactly the rows that person's page renders", () => {
    // u1 sees `shown`, `mine` and `shared` (u2's `theirs` is not theirs), and
    // their Activity map says -7,00 of u1 money landed in u2's category. That
    // money has no row on u1's page, so the summary must not carry it either —
    // the page has to add up. (`monthTotalsForPerson` is the household-wide
    // reading and would say -52,00.)
    const map = { shown: { [JUN]: -30_00 }, mine: { [JUN]: -15_00 }, theirs: { [JUN]: -7_00 } };
    const totals = planTotals(b, bm, 'u1', map);
    expect(totals).toEqual({ assigned: 140_00, activity: -45_00, available: 107_00 });
    // And it is the sum of the rendered rows: shown + mine + shared.
    expect(totals.activity).toBe(-30_00 + -15_00 + 0);
    expect(monthTotalsForPerson(bm, b.categories, 'u1', map).activity).toBe(-52_00);
  });
});

// ---------------------------------------------------------------------------
// The Archived page is the plan grid read through the archived filter, so the
// page, its group headers and the plan's one line must agree to the cent.
// ---------------------------------------------------------------------------

describe('the Archived page and the plan line', () => {
  const b = budgetOf({
    groups: [group('g1'), group('g2'), group('g3')],
    categories: [
      cat('live', 'g1'),
      cat('old1', 'g1', { hidden: true, userId: 'u1' }),
      cat('old2', 'g1', { hidden: true, userId: 'u2' }),
      cat('old3', 'g2', { hidden: true }),
      cat('old4', 'g2', { hidden: true, userId: 'u1' }),
    ],
  });
  const bm = month({
    live: { assigned: 999_00, available: 999_00 },
    old1: { assigned: 40_00, activity: -15_00, available: 25_00 },
    old2: { assigned: 10_00, activity: -4_00, available: 6_00 },
    old3: { assigned: 5_00, activity: -7_00, available: -2_00 },
    old4: { available: 3_00 },
  });
  const page = (over: Partial<PlanSectionsInput> = {}) =>
    buildPlanSections({
      budget: b,
      bm,
      filter: 'all',
      person: PERSON_ALL,
      activity: null,
      collapsed: {},
      expandedBundles: {},
      addCatGroup: null,
      addCatBundle: null,
      show: 'archived',
      ...over,
    });
  /** The categories the page draws, in display order. */
  const rowsOf = (sections: readonly PlanSection[]) => sections.flatMap((s) => s.data);
  const ids = (sections: readonly PlanSection[]) => rowsOf(sections).map((c) => planItemKey(c));
  /** The three numbers a row shows, summed the way the grid reads them. */
  const drawn = (sections: readonly PlanSection[]) =>
    rowsOf(sections).reduce(
      (acc, c) => {
        const f = categoryFigures(bm, planItemKey(c));
        return {
          assigned: acc.assigned + f.assigned,
          activity: acc.activity + activityFor(bm, planItemKey(c), null),
          available: acc.available + f.available,
        };
      },
      { assigned: 0, activity: 0, available: 0 },
    );

  test('only archived categories, grouped in budget order; a group with none is left out', () => {
    const sections = page();
    expect(sections.map((s) => s.group.id)).toEqual(['g1', 'g2']);
    expect(ids(sections)).toEqual(['old1', 'old2', 'old3', 'old4']);
    // Nothing live leaks in: the outer fixture's only archived category.
    expect(ids(build({ show: 'archived' }))).toEqual(['h']);
  });

  test("the plan's one line is the page's rows: same count, same three totals", () => {
    const sections = page();
    expect(archivedLine(b, bm, PERSON_ALL, null)).toEqual({
      count: rowsOf(sections).length,
      ...drawn(sections),
    });
    expect(archivedLine(b, bm, PERSON_ALL, null)).toEqual({
      count: 4,
      assigned: 55_00,
      activity: -26_00,
      available: 32_00,
    });
  });

  test('each group header totals exactly the rows under it', () => {
    for (const section of page()) {
      const rows = section.data.map(planItemKey);
      expect(rows).toEqual(section.groupCats.filter((c) => c.hidden).map((c) => c.id));
      // PlanGroupHeader draws these two functions over its section's categories:
      // the header can only total what the rows under it draw.
      const sums = sumFigures(
        bm,
        categoriesForPerson(section.groupCats, PERSON_ALL).map((c) => c.id),
      );
      expect(sums.assigned).toBe(rows.reduce((sum, id) => sum + categoryFigures(bm, id).assigned, 0));
      expect(sums.available).toBe(rows.reduce((sum, id) => sum + categoryFigures(bm, id).available, 0));
      expect(sumActivityFor(bm, section.groupCats, null)).toBe(
        rows.reduce((sum, id) => sum + activityFor(bm, id, null), 0),
      );
    }
  });

  test('the person filter narrows the page and the line the same way', () => {
    const map = { old1: { [JUN]: -9_00 }, old2: { [JUN]: -6_00 }, old4: { [JUN]: -1_00 } };
    const mine = page({ person: 'u1', activity: map });
    // old3 is shared, so both people's pages carry it; the owned rows do not cross.
    expect(ids(mine)).toEqual(['old1', 'old3', 'old4']);
    expect(activityFor(bm, 'old1', map)).toBe(-9_00);
    expect(activityFor(bm, 'old2', map)).toBe(-6_00);
    expect(archivedLine(b, bm, 'u1', map)).toEqual({
      count: 3,
      // A shared row draws 0 Activity under a person view (activityFor), so the
      // line counts exactly what the rows show.
      activity: -9_00 - 1_00,
      assigned: 45_00,
      available: 26_00,
    });

    const theirs = page({ person: 'u2', activity: map });
    expect(ids(theirs)).toEqual(['old2', 'old3']);
    expect(archivedLine(b, bm, 'u2', map).count).toBe(2);
  });

  test('a budget with nothing archived has no sections and an honest zero line', () => {
    const plain = budgetOf({ groups: [group('g1')], categories: [cat('a', 'g1')] });
    expect(page({ budget: plain })).toEqual([]);
    expect(archivedLine(plain, bm, PERSON_ALL, null)).toEqual({
      count: 0,
      assigned: 0,
      activity: 0,
      available: 0,
    });
  });
});

// ---------------------------------------------------------------------------
// budget-lul6: the "by account" chip narrows the same grid (both pages) and the
// summary describes exactly the rows it draws.
// ---------------------------------------------------------------------------

describe('the account chip', () => {
  // A group labelled itau: its unlabelled categories inherit the label.
  const itauGroup = { ...group('g1', 'Casa'), accountId: 'itau' };
  const b = budgetOf({
    groups: [group('g0'), itauGroup, group('g3')],
    categories: [
      cat('own', 'g0', { accountId: 'itau' }),
      cat('inherited', 'g1'),
      cat('card', 'g0', { accountId: 'visa' }),
      cat('loose', 'g3'),
      cat('ana', 'g0', { accountId: 'itau', userId: 'ana' }),
      cat('old', 'g1', { hidden: true }),
    ],
    accounts: [
      {
        id: 'visa',
        name: 'Visa',
        type: 'credit',
        group: 'CREDIT',
        onBudget: true,
        clearedBalance: 0,
        unclearedBalance: 0,
        settledBalance: 0,
        lastReconciledAt: null,
        userId: null,
      },
    ],
  });
  const bm = month(
    {
      own: { assigned: 10_00, activity: -4_00, available: 6_00 },
      inherited: { assigned: 20_00, activity: -3_00, available: 17_00 },
      card: { activity: -9_00, available: -9_00 },
      loose: { assigned: 5_00, available: 5_00 },
      ana: { assigned: 1_00, available: 1_00 },
      old: { available: 2_00 },
    },
    JUN,
    {
      // item 3 (budget-4u4d): this month's uncategorized spending is Itau's own
      // money, so under the Itau chip the page's first row is that spending and
      // "No account" holds none of it.
      uncategorized: { activity: -7_00, available: -7_00, cashOverspend: 7_00 },
      breakdown: {
        count: 2,
        cash: 7_00,
        accounts: [{ accountId: 'itau', spend: 7_00, count: 2 }],
        sweep: 7_00,
      },
    },
  );
  const page = (over: Partial<PlanSectionsInput> = {}) =>
    buildPlanSections({
      budget: b,
      bm,
      filter: 'all',
      person: PERSON_ALL,
      activity: null,
      collapsed: {},
      expandedBundles: {},
      addCatGroup: null,
      addCatBundle: null,
      ...over,
    });
  const rows = (sections: readonly PlanSection[]) =>
    sections.map((s) => [s.group.id, s.data.map(planItemKey)] as const);
  /** The same month with Visa's envelope as its own row (a card with no payment category). */
  const withEnvelope = {
    ...bm,
    payments: {
      'card:visa': {
        accountId: 'visa',
        assigned: 0,
        funded: 0,
        payments: 0,
        available: 4_00,
        debt: 9_00,
        underfunded: 5_00,
      },
    },
  } as BudgetMonth;

  test('an account draws its own labels plus what inherits its group label', () => {
    expect(rows(page({ account: 'itau' }))).toEqual([
      ['g0', ['own', 'ana']],
      ['g1', ['inherited']],
    ]);
  });

  test('"No account" draws only the rows filed nowhere, and drops the rest', () => {
    expect(rows(page({ account: ACCOUNT_NONE }))).toEqual([['g3', ['loose']]]);
  });

  test('the person chip and the account chip both apply', () => {
    expect(rows(page({ account: 'itau', person: 'ana' }))).toEqual([
      ['g0', ['own', 'ana']],
      ['g1', ['inherited']],
    ]);
    expect(rows(page({ account: 'visa', person: 'ana' }))).toEqual([['g0', ['card']]]);
  });

  test('the Archived page narrows the same way, and the plan line follows it', () => {
    expect(rows(page({ account: 'itau', show: 'archived' }))).toEqual([['g1', ['old']]]);
    expect(archivedLine(b, bm, PERSON_ALL, null, 'itau')).toEqual({
      count: 1,
      assigned: 0,
      activity: 0,
      available: 2_00,
    });
    expect(archivedLine(b, bm, PERSON_ALL, null, 'visa').count).toBe(0);
    expect(archivedLine(b, bm, PERSON_ALL, null, ACCOUNT_NONE).count).toBe(0);
  });

  test('the money rows belong to their account: Itau keeps its uncategorized row, an envelope is its card', () => {
    const ids = (account: string) => planMoneyRows(b, withEnvelope, account).map((r) => r.id);
    expect(ids(ACCOUNT_ALL)).toEqual(['uncategorized', 'card:visa']);
    // "No account" is categories' and deleted money only — uncategorized
    // spending happened in an account, so it is filed there.
    expect(ids(ACCOUNT_NONE)).toEqual([]);
    expect(ids('visa')).toEqual(['card:visa']);
    expect(ids('itau')).toEqual(['uncategorized']);
  });

  test('the summary is the rows the account page draws, uncategorized row included', () => {
    const totals = planTotals(b, withEnvelope, PERSON_ALL, null, 'itau');
    // own + ana + inherited (old is hidden and still counts), plus Itau's
    // uncategorized row: −7,00 of Activity and Available.
    expect(totals).toEqual({ assigned: 31_00, activity: -14_00, available: 19_00 });
    const none = planTotals(b, withEnvelope, PERSON_ALL, null, ACCOUNT_NONE);
    // loose only: the uncategorized money is an account's row, not "no account".
    expect(none).toEqual({ assigned: 5_00, activity: 0, available: 5_00 });
    // the card's own category row, plus its envelope's row.
    const card = planTotals(b, withEnvelope, PERSON_ALL, null, 'visa');
    expect(card).toEqual({ assigned: 0, activity: -9_00, available: -5_00 });
  });

  test('a group header totals the account’s rows, never the whole group', () => {
    // Under an account chip the Mes-style case bites: one group can hold rows
    // filed under several accounts. The header sums `groupCats`, so that list
    // must already be the account's, or the header explains money the rows
    // beneath it do not show.
    for (const section of page({ account: 'itau' })) {
      const ids = section.data.map(planItemKey);
      expect(section.groupCats.map((c) => c.id)).toEqual(ids);
      const sums = sumFigures(
        bm,
        categoriesForPerson(section.groupCats, PERSON_ALL).map((c) => c.id),
      );
      expect(sums.assigned).toBe(ids.reduce((sum, id) => sum + categoryFigures(bm, id).assigned, 0));
      expect(sums.available).toBe(ids.reduce((sum, id) => sum + categoryFigures(bm, id).available, 0));
      expect(sumActivityFor(bm, section.groupCats, null)).toBe(
        ids.reduce((sum, id) => sum + activityFor(bm, id, null), 0),
      );
    }
  });
});
