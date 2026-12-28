/** The import's account: the chosen one or the suggestion for the loaded file, and remembering it. */

import { useIsFocused } from 'expo-router';
import { useEffect, useState } from 'react';

import type { AccountRow } from '@/budget/data/rows';
import { useService } from '@/platform/di/ServiceContext';
import { LastImportAccountStoreToken } from '../parsers/last-account-store';
import type { FileSummary } from './fileSummary.logic';
import { resolveImportAccount } from './importAccount.logic';

export function useImportAccount({
  budgetId,
  accounts,
  linkedId,
  summary,
  idle,
}: {
  budgetId: string | null | undefined;
  accounts: AccountRow[] | undefined;
  /** The route's `?account=`. */
  linkedId: string | undefined;
  summary: FileSummary | null;
  /** No file is under review. */
  idle: boolean;
}) {
  const store = useService(LastImportAccountStoreToken);
  // A tap and the deep link are the same choice, good for one file: the page
  // drops it (`chooseAccount(null)`) once that file is imported or replaced.
  const [chosenId, chooseAccount] = useState<string | null>(linkedId ?? null);
  useEffect(() => chooseAccount(linkedId ?? null), [linkedId, budgetId]);
  // The page stays mounted as a tab: opened again from the same account, the
  // link is unchanged but counts again, unless a review is still open.
  const focused = useIsFocused();
  useEffect(() => {
    if (focused && idle) chooseAccount(linkedId ?? null);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- on arrival only, not when a review ends here
  }, [focused]);

  const formatKey = summary?.memoryKey ?? null;
  const memory = budgetId && formatKey ? `${budgetId}/${formatKey}` : null;
  const [remembered, setRemembered] = useState<{ of: string; accountId: string | null } | null>(null);
  useEffect(() => {
    if (!memory || !budgetId || !formatKey) return;
    let current = true;
    const done = (accountId: string | null) => current && setRemembered({ of: memory, accountId });
    store.load(budgetId, formatKey).then(done, () => done(null));
    return () => {
      current = false;
    };
  }, [store, memory, budgetId, formatKey]);

  const account = resolveImportAccount({
    accounts,
    chosenId,
    rememberedId: memory === null ? null : remembered?.of === memory ? remembered.accountId : undefined,
    format: summary?.format ?? null,
  });

  /** After an import: the next file of this format suggests the same account. */
  const remember = (accountId: string) => {
    if (!memory || !budgetId || !formatKey) return;
    setRemembered({ of: memory, accountId });
    void store.save(budgetId, formatKey, accountId).catch(() => {});
  };

  return { account, chooseAccount, remember };
}
