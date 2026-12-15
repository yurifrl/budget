/**
 * The page's tab and Transfers account, read from and written to the URL (see
 * `tabs.logic.ts`). A tab switch pushes a history entry, so browser back and
 * forward walk the tabs; an account switch replaces the current one. A path
 * under `/categorize` that names no tab goes back to Bundles.
 */

import { useGlobalSearchParams, usePathname, useRouter } from 'expo-router';
import { useEffect, useRef } from 'react';

import { onCategorizeRoute } from './leave.store';
import { viewFromPath, viewHref, type CategorizeViewMode } from './tabs.logic';

export interface CategorizeRoute {
  view: CategorizeViewMode;
  setView: (view: CategorizeViewMode) => void;
  /** The Transfers sub-tab the URL names; null when none is named. */
  account: string | null;
  setAccount: (accountId: string) => void;
}

export function useCategorizeRoute(): CategorizeRoute {
  const pathname = usePathname();
  const router = useRouter();
  const params = useGlobalSearchParams<{ with?: string | string[] }>();
  const parsed = viewFromPath(pathname);
  const view = parsed ?? 'bundles';
  const account = view === 'transfers' && typeof params.with === 'string' ? params.with : null;

  // The account last shown, so leaving Transfers and coming back opens it again.
  const lastAccount = useRef<string | null>(null);
  useEffect(() => {
    if (account) lastAccount.current = account;
  }, [account]);

  const unknown = parsed === null && onCategorizeRoute(pathname);
  useEffect(() => {
    if (unknown) router.replace(viewHref('bundles') as never);
  }, [unknown, router]);

  return {
    view,
    setView: (next) => {
      if (next === view) return;
      router.push(viewHref(next, lastAccount.current) as never);
    },
    account,
    setAccount: (accountId) => {
      if (accountId !== account) router.setParams({ with: accountId });
    },
  };
}
