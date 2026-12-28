/**
 * Which account each statement format was last imported into, per budget, on
 * this device: the next file of that format suggests it. `formatKey` comes
 * from `statementMemoryKey` (../flow/fileSummary.logic).
 */

import { token } from '@/platform/di/container';
import type { KVStore } from '@/platform/storage/types';

export interface LastImportAccountStore {
  load(budgetId: string, formatKey: string): Promise<string | null>;
  save(budgetId: string, formatKey: string, accountId: string): Promise<void>;
}

const key = (budgetId: string, formatKey: string): string => `budget.import.lastAccount.${budgetId}.${formatKey}`;

export function createLastImportAccountStore(kv: KVStore): LastImportAccountStore {
  return {
    load: (budgetId, formatKey) => kv.get<string | null>(key(budgetId, formatKey), null),
    save: (budgetId, formatKey, accountId) => kv.set(key(budgetId, formatKey), accountId),
  };
}

/** DI token for the last-account store. */
export const LastImportAccountStoreToken = token<LastImportAccountStore>('LastImportAccountStore');
