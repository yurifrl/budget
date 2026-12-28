/** The import's account: the pick, the deep link or the suggestion for the loaded file, and remembering it. */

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
}: {
  budgetId: string | null | undefined;
  accounts: AccountRow[] | undefined;
  /** The route's `?account=`. */
  linkedId: string | undefined;
  summary: FileSummary | null;
}) {
  const store = useService(LastImportAccountStoreToken);
  const [pickedId, setPickedId] = useState<string | null>(null);
  // The page stays mounted as a tab: arriving from another account, or in
  // another budget, starts without the earlier pick.
  useEffect(() => setPickedId(null), [linkedId, budgetId]);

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
    pickedId,
    linkedId,
    rememberedId: memory === null ? null : remembered?.of === memory ? remembered.accountId : undefined,
    format: summary?.format ?? null,
  });

  /** After an import: the next file of this format suggests the same account. */
  const remember = (accountId: string) => {
    if (!memory || !budgetId || !formatKey) return;
    setRemembered({ of: memory, accountId });
    void store.save(budgetId, formatKey, accountId).catch(() => {});
  };

  return { account, pickAccount: setPickedId, remember };
}
