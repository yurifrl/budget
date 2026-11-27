/**
 * The Plan grid's rows: one section per category group, holding the visible
 * categories, bundle roll-ups (with their children when expanded) and the
 * inline "add category" sentinel. Pure: the screen feeds it the budget, the
 * engine's month and its view state.
 */
import { bundleRowKey } from './bundleDrop';
import { planRows, type PlanRow } from './bundles';
import {
  activityFor,
  categoriesForPerson,
  PERSON_ALL,
  sumActivityFor,
  type ActivityMap,
  type PersonFilter,
} from './people';
import { matchesPlanFilter, type PlanFilterKey } from './planFilter';
import type { Budget, Category, CategoryGroup, Cents } from './types';
import {
  categoryFigures,
  DELETED_CATEGORIES_ID,
  sumFigures,
  UNCATEGORIZED_ID,
  type BudgetMonth,
  type FigureTotals,
} from './zeroSum';

/** SectionList sentinel row for the inline "add category" input. */
export const ADD_SENTINEL = '__add_category__';

/** A bundle roll-up row (same shape as the screen's `BundleItem`). */
export type PlanBundleRow = Extract<PlanRow, { kind: 'bundle' }>;

/** One plan SectionList section: a group and its visible rows (string = ADD_SENTINEL). */
export type PlanItem = Category | PlanBundleRow | typeof ADD_SENTINEL;
export interface PlanSection {
  group: CategoryGroup;
  data: readonly PlanItem[];
  hasCats: boolean;
}

const isBundleRow = (x: PlanItem): x is PlanBundleRow =>
  typeof x === 'object' && x !== null && (x as { kind?: unknown }).kind === 'bundle';

export interface PlanSectionsInput {
  budget: Budget;
  bm: BudgetMonth;
  filter: PlanFilterKey;
  person: PersonFilter;
  /** Per-person activity (null = household). */
  activity: ActivityMap | null;
  /** Group id -> collapsed. */
  collapsed: Readonly<Record<string, boolean>>;
  /** Bundle id -> expanded. */
  expandedBundles: Readonly<Record<string, boolean>>;
  /** Group whose inline "add category" row is open. */
  addCatGroup: string | null;
  /** "Add category here": the inline add row opens inside this bundle. */
  addCatBundle: string | null;
}

export function buildPlanSections({
  budget,
  bm,
  filter,
  person,
  activity,
  collapsed,
  expandedBundles,
  addCatGroup,
  addCatBundle,
}: PlanSectionsInput): PlanSection[] {
  return budget.groups
    .map((g): PlanSection => {
      const cats = categoriesForPerson(
        budget.categories.filter((c) => c.groupId === g.id && !c.hidden && matchesPlanFilter(c, bm, filter)),
        person,
      );
      if (collapsed[g.id] && addCatGroup !== g.id)
        return { group: g, data: [] as PlanItem[], hasCats: cats.length > 0 };
      const items: PlanItem[] = [];
      for (const row of planRows(cats, budget.bundles, (c) => ({
        assigned: categoryFigures(bm, c.id).assigned,
        activity: activityFor(bm, c.id, activity),
        available: categoryFigures(bm, c.id).available,
      }))) {
        if (row.kind === 'category') items.push(row.category);
        else {
          items.push(row);
          if (expandedBundles[row.bundle.id]) items.push(...row.children);
          if (addCatGroup === g.id && addCatBundle === row.bundle.id) items.push(ADD_SENTINEL);
        }
      }
      if (addCatGroup === g.id) {
        if (!addCatBundle) items.push(ADD_SENTINEL);
        return { group: g, data: items, hasCats: true };
      }
      return { group: g, data: items, hasCats: cats.length > 0 };
    })
    // YNAB parity: an inline-added empty group stays visible on the "all"
    // filter (ready for ＋ add-category), and a collapsed group keeps its
    // header row whenever it still holds visible categories.
    .filter(
      (s) =>
        s.data.length > 0 ||
        (filter === 'all' && person === PERSON_ALL && (s.hasCats || !collapsed[s.group.id])) ||
        // A collapsed group keeps its header while it still holds categories visible to the person.
        (person !== PERSON_ALL && s.hasCats),
    );
}

/** SectionList key of one row: the sentinel itself, `bundle:<id>`, or the category id. */
export function planItemKey(item: PlanItem): string {
  return typeof item === 'string' ? item : isBundleRow(item) ? bundleRowKey(item.bundle.id) : item.id;
}

/** Drop-target row keys in display order (category ids and `bundle:<id>`). */
export function dropRowOrder(sections: readonly PlanSection[]): string[] {
  return sections.flatMap((s) =>
    s.data.flatMap((row) => (typeof row === 'string' ? [] : [isBundleRow(row) ? bundleRowKey(row.bundle.id) : row.id])),
  );
}

/**
 * The categories the archived section lists: the same owner filter every other
 * row uses, then archived (N3a). One function, so the section, the page and the
 * summary that counts them cannot disagree about who owns what.
 */
export function archivedCategories(budget: Budget, person: PersonFilter): Category[] {
  return categoriesForPerson(budget.categories, person).filter((c) => c.hidden);
}

/** One archived category on the Archived page: the category and its month figures. */
export interface ArchivedRow {
  category: Category;
  figures: FigureTotals;
}

/** One Archived page section: a group, its archived categories and their sum. */
export interface ArchivedSection {
  group: CategoryGroup;
  rows: readonly ArchivedRow[];
  totals: FigureTotals;
}

/** Sum of archived rows' figures: the section header and the footer's single total. */
export function sumArchivedRows(rows: readonly ArchivedRow[]): FigureTotals {
  return rows.reduce<FigureTotals>(
    (acc, row) => ({
      assigned: acc.assigned + row.figures.assigned,
      activity: acc.activity + row.figures.activity,
      available: acc.available + row.figures.available,
    }),
    { assigned: 0, activity: 0, available: 0 },
  );
}

/**
 * The Archived page's sections: the plan grid's own shape — one section per
 * group, in budget order, holding only that group's archived categories — so
 * the page is the grid read through one filter. A group with nothing archived
 * is left out: the page lists what was archived, not the plan. The owner filter
 * and the per-person Activity are the rules the plan's own rows use, so the
 * page, the footer and the summary cannot disagree about a number.
 */
export function archivedSections(
  budget: Budget,
  bm: BudgetMonth,
  person: PersonFilter,
  activity: ActivityMap | null,
): ArchivedSection[] {
  const archived = archivedCategories(budget, person);
  return budget.groups.flatMap((group) => {
    const cats = archived.filter((c) => c.groupId === group.id);
    if (cats.length === 0) return [];
    // The three columns the grid shows; the row carries no `kind`, so a payment
    // category and a spending category look the same here.
    const rows = cats.map((category): ArchivedRow => {
      const figures = categoryFigures(bm, category.id);
      return {
        category,
        figures: {
          assigned: figures.assigned,
          activity: activityFor(bm, category.id, activity),
          available: figures.available,
        },
      };
    });
    // The header's totals are the rows' sum, never a second reading of the month.
    return [{ group, rows, totals: sumArchivedRows(rows) }];
  });
}

/** One row of money the grid has no category for, but which the page still owes a row. */
export interface PlanMoneyRow {
  id: string;
  /** The row's own name; null when the screen supplies a translated label. */
  name: string | null;
  /** The row's own Assigned; null when it has none (the Uncategorized row). */
  assigned: Cents | null;
  activity: Cents;
  available: Cents;
}

/**
 * The rows that keep the page honest (budget-vyk0): money inside the identity
 * that no category row carries, so Ready to Assign plus every Available on the
 * page equals the cash in on-budget accounts, to the cent. Each carries the
 * same three columns as a category row, so the footer and the totals add up.
 *
 * - the automatic "uncategorized transactions" row: this month's spending whose
 *   leg has no live category (`UNCATEGORIZED_ID`, parity §3). It has no
 *   Assigned of its own, so that column stays blank;
 * - the automatic "deleted categories" row: a soft-deleted category that still
 *   holds money or spending (`DELETED_CATEGORIES_ID`);
 * - a payment envelope with no category row to show it: a card with no payment
 *   category (`card:<accountId>`, spec P8), or a payment category deleted
 *   before the API refused that (N5). It is named after its card.
 *
 * Hidden categories keep their own rows in the hidden section, and payment
 * categories keep their group rows, so neither appears here.
 */
export function planMoneyRows(budget: Budget, bm: BudgetMonth): PlanMoneyRow[] {
  const rows: PlanMoneyRow[] = [];
  const uncat = bm.uncategorized;
  if (uncat.activity !== 0 || uncat.available !== 0) {
    rows.push({
      id: UNCATEGORIZED_ID,
      name: null,
      assigned: null,
      activity: uncat.activity,
      available: uncat.available,
    });
  }
  const gone = bm.orphaned;
  if (gone.assigned !== 0 || gone.activity !== 0 || gone.available !== 0) {
    rows.push({
      id: DELETED_CATEGORIES_ID,
      name: null,
      assigned: gone.assigned,
      activity: gone.activity,
      available: gone.available,
    });
  }
  const categoryIds = new Set(budget.categories.map((c) => c.id));
  for (const [key, payment] of Object.entries(bm.payments)) {
    if (categoryIds.has(key)) continue; // a live payment category has its own row
    const name = budget.accounts.find((a) => a.id === payment.accountId)?.name ?? null;
    const activity = payment.funded - payment.payments;
    if (payment.assigned === 0 && activity === 0 && payment.available === 0) continue;
    rows.push({ id: key, name, assigned: payment.assigned, activity, available: payment.available });
  }
  return rows;
}

/** Every number the month summary shows, once the money rows are counted. */
export interface PlanTotals {
  assigned: Cents;
  activity: Cents;
  available: Cents;
}

/**
 * The month's three totals over everything the page renders: the person's
 * categories plus the automatic money rows (budget-vyk0 review item 7). The
 * money rows are household money — a deleted category or an uncategorized leg
 * has no owner — so a person filter narrows the categories only.
 *
 * Hidden money is counted whether or not the hidden section is expanded: the
 * money exists, so the page must own up to it (N3).
 *
 * Activity is the one column where "the person's" can mean two things, and this
 * function picks the one the page can prove: the same per-row quantity the
 * Activity cells show (`activityFor` with the person's map), summed over exactly
 * the rows rendered. A person's transaction that landed in another owner's
 * category has no row on this page, so counting it would make the summary
 * explain money the page cannot show — the very mismatch N3 is about. The
 * household-wide reading (every category, the person's map:
 * `monthTotalsForPerson`) differs by exactly that money, 911,70 on the Casa
 * budget; switching is one line here.
 */
export function planTotals(
  budget: Budget,
  bm: BudgetMonth,
  person: PersonFilter,
  map: ActivityMap | null,
): PlanTotals {
  const shown = categoriesForPerson(budget.categories, person);
  const figures = sumFigures(
    bm,
    shown.map((c) => c.id),
  );
  let assigned = figures.assigned;
  let activity = sumActivityFor(bm, shown, map);
  let available = figures.available;
  for (const row of planMoneyRows(budget, bm)) {
    assigned += row.assigned ?? 0;
    activity += row.activity;
    available += row.available;
  }
  return { assigned, activity, available };
}
