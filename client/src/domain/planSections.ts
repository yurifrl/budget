/**
 * The Plan grid's rows: one section per category group, holding the visible
 * categories, bundle roll-ups (with their children when expanded) and the
 * inline "add category" sentinel. Pure: the screen feeds it the budget, the
 * engine's month and its view state.
 */
import {
  ACCOUNT_ALL,
  accountOwners,
  categoryInAccount,
  moneyRowInAccount,
  type AccountFilter,
  type AccountOwners,
} from './accountFilter';
import { bundleRowKey } from './bundleDrop';
import { planRows, type PlanRow } from './bundles';
import { groupCategories } from './engine';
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
import { uncategorizedFacts } from './uncategorized';
import {
  categoryFigures,
  DELETED_CATEGORIES_ID,
  sumFigures,
  UNCATEGORIZED_ID,
  type BudgetMonth,
} from './zeroSum';

/** SectionList sentinel row for the inline "add category" input. */
export const ADD_SENTINEL = '__add_category__';

/** A bundle roll-up row (same shape as the screen's `BundleItem`). */
export type PlanBundleRow = Extract<PlanRow, { kind: 'bundle' }>;

/**
 * Which categories the grid lists: the plan's live ones, or the archived ones
 * (the Archived page). One builder, one set of rows and headers for both.
 */
export type PlanGridShow = 'live' | 'archived';

/** One plan SectionList section: a group and its visible rows (string = ADD_SENTINEL). */
export type PlanItem = Category | PlanBundleRow | typeof ADD_SENTINEL;
export interface PlanSection {
  group: CategoryGroup;
  /** The rows the grid draws for this group. */
  data: readonly PlanItem[];
  /**
   * The categories this group's header sums: the plan's rule is the group's
   * live categories, the Archived page's rule is the rows it lists — either
   * way a header and its rows cannot disagree (N3d).
   */
  groupCats: readonly Category[];
  hasCats: boolean;
}

const isBundleRow = (x: PlanItem): x is PlanBundleRow =>
  typeof x === 'object' && x !== null && (x as { kind?: unknown }).kind === 'bundle';

export interface PlanSectionsInput {
  budget: Budget;
  bm: BudgetMonth;
  filter: PlanFilterKey;
  person: PersonFilter;
  /** Plan "by account" chip: an account id, ACCOUNT_ALL or ACCOUNT_NONE (default ACCOUNT_ALL). */
  account?: AccountFilter;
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
  /**
   * Which categories the grid lists (default 'live'). The archived page ignores
   * the plan's chips and collapse state: it lists every archived category of
   * the person, which is what the Plan page's archived line counts.
   */
  show?: PlanGridShow;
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
  account = ACCOUNT_ALL,
  show = 'live',
}: PlanSectionsInput): PlanSection[] {
  const owners = accountOwners(budget);
  if (show === 'archived') return archivedPlanSections(budget, person, account, owners);
  return budget.groups
    // A group whose every category is archived belongs to the Archived page, not
    // to the plan; a group with no categories at all keeps its header so the
    // inline "add category" row still has somewhere to land.
    .filter((g) => {
      const own = budget.categories.filter((c) => c.groupId === g.id);
      return own.length === 0 || own.some((c) => !c.hidden);
    })
    .map((g): PlanSection => {
      // The header totals what the section can list: the group's own rows,
      // narrowed by the account chip exactly like the rows are (the person
      // filter narrows again inside `rollupForPerson`).
      const groupCats = groupCategories(budget, g.id).filter((c) => categoryInAccount(account, c, owners));
      const cats = categoriesForPerson(
        budget.categories.filter(
          (c) =>
            c.groupId === g.id &&
            !c.hidden &&
            matchesPlanFilter(c, bm, filter) &&
            categoryInAccount(account, c, owners),
        ),
        person,
      );
      if (collapsed[g.id] && addCatGroup !== g.id)
        return { group: g, data: [] as PlanItem[], groupCats, hasCats: cats.length > 0 };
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
        return { group: g, data: items, groupCats, hasCats: true };
      }
      return { group: g, data: items, groupCats, hasCats: cats.length > 0 };
    })
    // YNAB parity: an inline-added empty group stays visible on the "all"
    // filter (ready for ＋ add-category), and a collapsed group keeps its
    // header row whenever it still holds visible categories.
    .filter(
      (s) =>
        s.data.length > 0 ||
        // The budget-wide "all" view keeps an empty group's header so ＋ still has
        // somewhere to land; any narrowing (person or account) drops a group with
        // nothing left to show.
        (filter === 'all' && person === PERSON_ALL && account === ACCOUNT_ALL && (s.hasCats || !collapsed[s.group.id])) ||
        ((person !== PERSON_ALL || account !== ACCOUNT_ALL) && s.hasCats),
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
 * The categories the Archived page lists: the same owner and account filters
 * every other row uses, then archived (N3a). One function, so the section, the
 * page and the Plan page's archived line cannot disagree about who owns what.
 */
export function archivedCategories(
  budget: Budget,
  person: PersonFilter,
  account: AccountFilter = ACCOUNT_ALL,
  owners: AccountOwners = accountOwners(budget),
): Category[] {
  return categoriesForPerson(budget.categories, person).filter(
    (c) => c.hidden && categoryInAccount(account, c, owners),
  );
}

/** The Plan page's single archived line: how many archived categories the person's page holds, and their totals. */
export interface ArchivedLine {
  count: number;
  assigned: Cents;
  activity: Cents;
  available: Cents;
}

/**
 * The Plan page's one line about archived categories: the count and the three
 * columns, summed exactly as the Archived page's rows are (`categoryFigures`
 * for Assigned and Available, `activityFor` for Activity), so the line and the
 * page it links to always agree.
 */
export function archivedLine(
  budget: Budget,
  bm: BudgetMonth,
  person: PersonFilter,
  activity: ActivityMap | null,
  account: AccountFilter = ACCOUNT_ALL,
): ArchivedLine {
  const cats = archivedCategories(budget, person, account);
  const figures = sumFigures(
    bm,
    cats.map((c) => c.id),
  );
  return {
    count: cats.length,
    assigned: figures.assigned,
    activity: sumActivityFor(bm, cats, activity),
    available: figures.available,
  };
}

/**
 * The Archived page's sections: the grid's own shape, one per group holding
 * that group's archived categories. The header gets every archived category of
 * the group (then narrows by person inside `rollupForPerson`, exactly as the
 * plan's header does), so a header and its rows always total the same thing.
 */
function archivedPlanSections(
  budget: Budget,
  person: PersonFilter,
  account: AccountFilter,
  owners: AccountOwners,
): PlanSection[] {
  const listed = archivedCategories(budget, person, account, owners);
  const owned = archivedCategories(budget, PERSON_ALL, account, owners);
  return budget.groups
    .map((group): PlanSection => {
      const rows = listed.filter((c) => c.groupId === group.id);
      return {
        group,
        data: rows,
        groupCats: owned.filter((c) => c.groupId === group.id),
        hasCats: rows.length > 0,
      };
    })
    .filter((s) => s.data.length > 0);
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
 * The plan's automatic first row (YNAB parity §3): this month's uncategorized
 * spending, drawn above every group and above Credit Card Payments, and a link
 * to the Categorize page where the person gives those legs a category. It has
 * no Assigned of its own, and it is absent — exactly as YNAB hides it — when
 * the month has no uncategorized transaction, the same count its name shows
 * (`uncategorizedFacts`).
 */
export function uncategorizedRow(bm: BudgetMonth, account: AccountFilter = ACCOUNT_ALL): PlanMoneyRow | null {
  const facts = uncategorizedFacts(bm, account);
  if (!facts) return null;
  return {
    id: UNCATEGORIZED_ID,
    name: null,
    assigned: null,
    activity: facts.activity,
    available: facts.available,
  };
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
export function planMoneyRows(budget: Budget, bm: BudgetMonth, account: AccountFilter = ACCOUNT_ALL): PlanMoneyRow[] {
  const rows: PlanMoneyRow[] = [];
  const uncat = uncategorizedRow(bm, account);
  if (uncat) rows.push(uncat);
  const gone = bm.orphaned;
  // A deleted category's money has no account label, so it is the "no account"
  // chip's money — the same rule the payment envelopes follow.
  if ((gone.assigned !== 0 || gone.activity !== 0 || gone.available !== 0) && moneyRowInAccount(account, bm, DELETED_CATEGORIES_ID)) {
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
    if (!moneyRowInAccount(account, bm, key)) continue; // a card's envelope is its card's
    const name = budget.accounts.find((a) => a.id === payment.accountId)?.name ?? null;
    const activity = payment.funded - payment.payments;
    if (payment.assigned === 0 && activity === 0 && payment.available === 0) continue;
    rows.push({ id: key, name, assigned: payment.assigned, activity, available: payment.available });
  }
  return rows;
}

/**
 * The money rows the footer draws: every row above except the uncategorized
 * one, which the page's first row now carries (`uncategorizedRow`). The account
 * chip narrows them exactly as it narrows the first row, so the footer and the
 * page's first row never disagree about who owns which money.
 */
export function footerMoneyRows(budget: Budget, bm: BudgetMonth, account: AccountFilter = ACCOUNT_ALL): PlanMoneyRow[] {
  return planMoneyRows(budget, bm, account).filter((r) => r.id !== UNCATEGORIZED_ID);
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
 *
 * The account chip narrows both halves: the categories and the money rows, so
 * the summary keeps describing exactly the rows the page draws.
 */
export function planTotals(
  budget: Budget,
  bm: BudgetMonth,
  person: PersonFilter,
  map: ActivityMap | null,
  account: AccountFilter = ACCOUNT_ALL,
): PlanTotals {
  const owners = accountOwners(budget);
  const shown = categoriesForPerson(budget.categories, person).filter((c) => categoryInAccount(account, c, owners));
  const figures = sumFigures(
    bm,
    shown.map((c) => c.id),
  );
  let assigned = figures.assigned;
  let activity = sumActivityFor(bm, shown, map);
  let available = figures.available;
  for (const row of planMoneyRows(budget, bm, account)) {
    assigned += row.assigned ?? 0;
    activity += row.activity;
    available += row.available;
  }
  return { assigned, activity, available };
}
