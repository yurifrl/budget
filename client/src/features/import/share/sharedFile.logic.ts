/**
 * How a shared file reaches the import page. The system URL already routes
 * there (`app/+native-intent`), but that route is lost behind the sign-in
 * page, and the budget shell sends a person with no active budget home. The
 * file waits; this decides when to go (again).
 */
import { SHARED_FILE_ROUTE } from '@/platform/import/sharedFile';

export type SharedFileStep = { kind: 'wait' } | { kind: 'go' } | { kind: 'open-budget'; budgetId: string };

const WAIT: SharedFileStep = { kind: 'wait' };

export function sharedFileStep(s: {
  pending: boolean;
  /** The import page was already tried for this file. */
  tried: boolean;
  pathname: string;
  activeBudgetId: string | null | undefined;
  budgets: readonly { id: string; archived_at?: string | null }[] | undefined;
}): SharedFileStep {
  if (!s.pending || s.pathname === SHARED_FILE_ROUTE) return WAIT;
  // First try: the budget shell restores the last used budget by itself.
  if (!s.tried) return { kind: 'go' };
  if (s.pathname !== '/') return s.activeBudgetId ? { kind: 'go' } : WAIT;
  // Sent home: no last budget. An only budget needs no question; otherwise the
  // person opens one, which leaves this page, and the file follows.
  const open = s.activeBudgetId ? [] : (s.budgets ?? []).filter((b) => !b.archived_at);
  return open.length === 1 ? { kind: 'open-budget', budgetId: open[0].id } : WAIT;
}
