/**
 * The page's tab, read from and written to the URL (see `tabs.logic.ts`). A
 * tab switch pushes a history entry, so browser back and forward walk the
 * tabs. A path under `/categorize` that names no tab goes back to Bundles.
 */

import { usePathname, useRouter } from 'expo-router';
import { useEffect } from 'react';

import { onCategorizeRoute } from './leave.store';
import { viewFromPath, viewHref, type CategorizeViewMode } from './tabs.logic';

export interface CategorizeRoute {
  view: CategorizeViewMode;
  setView: (view: CategorizeViewMode) => void;
}

export function useCategorizeRoute(): CategorizeRoute {
  const pathname = usePathname();
  const router = useRouter();
  const parsed = viewFromPath(pathname);
  const view = parsed ?? 'bundles';

  const unknown = parsed === null && onCategorizeRoute(pathname);
  useEffect(() => {
    if (unknown) router.replace(viewHref('bundles') as never);
  }, [unknown, router]);

  return {
    view,
    setView: (next) => {
      if (next === view) return;
      router.push(viewHref(next) as never);
    },
  };
}
