/**
 * The page's four tabs and their URLs: Bundles at `/categorize`, One by one at
 * `/categorize/one`, Transfers at `/categorize/transfers` (the account sub-tab
 * in `?with=<id>`: not `account`, which the shell's rail reads as "this
 * account's register is open" on any route) and None at `/categorize/none`. One route layout renders
 * the page for all four, so switching tab changes the URL without remounting
 * the page and its in-flight state. Each tab label says how many items wait in
 * it.
 */

export type CategorizeViewMode = 'bundles' | 'one' | 'transfers' | 'none';

/** The tabs in the order they show. */
export const CATEGORIZE_VIEWS: readonly CategorizeViewMode[] = ['bundles', 'one', 'transfers', 'none'];

const ROOT = '/categorize';

/** The path segment after `/categorize`; Bundles is the page's own root. */
const SEGMENT: Record<CategorizeViewMode, string | null> = {
  bundles: null,
  one: 'one',
  transfers: 'transfers',
  none: 'none',
};

/**
 * The tab a path names; null for a path under `/categorize` that names no tab
 * (the page sends it back to Bundles) or a path outside the page.
 */
export function viewFromPath(pathname: string): CategorizeViewMode | null {
  const path = pathname.replace(/[?#].*$/, '').replace(/\/+$/, '');
  if (path === ROOT) return 'bundles';
  if (!path.startsWith(`${ROOT}/`)) return null;
  const segment = path.slice(ROOT.length + 1);
  return CATEGORIZE_VIEWS.find((view) => SEGMENT[view] === segment) ?? null;
}

/** The URL of a tab; Transfers carries its account sub-tab when one is picked. */
export function viewHref(view: CategorizeViewMode, account?: string | null): string {
  const segment = SEGMENT[view];
  const path = segment ? `${ROOT}/${segment}` : ROOT;
  return view === 'transfers' && account ? `${path}?with=${encodeURIComponent(account)}` : path;
}

export type TabCounts = Record<CategorizeViewMode, number>;

/**
 * How many items wait in each tab, from what the page shows (the queue
 * figures already leave out the rows in the "Leaving uncategorized" strip):
 * - Bundles: the rows its bundles file (what "Accept all" would file);
 * - One by one: every row of the category queue;
 * - Transfers: Jev's transfer answers still listed plus the matcher's suggestions;
 * - None: the rows with no suggestion, the manual-pick group.
 */
export function categorizeTabCounts(s: {
  bundled: number;
  queueLeft: number;
  manual: number;
  transferAnswers: number;
  matcherSuggestions: number;
}): TabCounts {
  return {
    bundles: s.bundled,
    one: s.queueLeft,
    transfers: s.transferAnswers + s.matcherSuggestions,
    none: s.manual,
  };
}
