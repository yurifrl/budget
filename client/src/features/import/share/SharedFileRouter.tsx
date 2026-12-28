/** Takes a shared file to the import page once the person is signed in and in a budget. Renders nothing. */
import { usePathname, useRouter } from 'expo-router';
import { useEffect, useRef } from 'react';
import { Platform } from 'react-native';

import { useGetBudgetsQuery } from '@/budget/data/api';
import { pendingImportFile, SHARED_FILE_ROUTE } from '@/platform/import/sharedFile';
import { usePendingImportFile } from '@/platform/import/usePendingImportFile';
import { useAppDispatch, useAppSelector } from '@/state/hooks';
import { switchBudget } from '@/state/thunks';
import { selectActiveBudgetId } from '@/state/ui';
import { sharedFileStep } from './sharedFile.logic';

export function SharedFileRouter() {
  const pending = usePendingImportFile();
  const pathname = usePathname();
  const router = useRouter();
  const dispatch = useAppDispatch();
  const activeBudgetId = useAppSelector((s) => selectActiveBudgetId(s));
  const { data: budgets } = useGetBudgetsQuery(undefined, { skip: !pending });
  const triedId = useRef<number | null>(null);

  useEffect(() => {
    if (!pending) return;
    const step = sharedFileStep({ pending: true, tried: triedId.current === pending.id, pathname, activeBudgetId, budgets });
    if (pathname === SHARED_FILE_ROUTE) triedId.current = pending.id;
    if (step.kind === 'wait') return;
    triedId.current = pending.id;
    if (step.kind === 'go') router.navigate(SHARED_FILE_ROUTE);
    else void dispatch(switchBudget(step.budgetId)).then(() => router.navigate(SHARED_FILE_ROUTE));
  }, [pending, pathname, activeBudgetId, budgets, router, dispatch]);

  useDevShare();
  return null;
}

/**
 * Dev web only: `budgetDevShareFile('a.csv', text)` in the console stands in
 * for the share sheet, which needs a native build. Everything after the
 * file:// URL is the same path.
 */
function useDevShare() {
  useEffect(() => {
    if (!__DEV__ || Platform.OS !== 'web') return;
    const share = (name: string, text: string) =>
      pendingImportFile.offer({ name, read: async () => ({ name, text, bytes: new TextEncoder().encode(text) }) });
    Object.assign(globalThis, { budgetDevShareFile: share });
  }, []);
}
