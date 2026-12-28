import { useSyncExternalStore } from 'react';

import { pendingImportFile, type PendingImportFile } from './sharedFile';

/** The shared file waiting for the import page, or null. */
export function usePendingImportFile(): PendingImportFile | null {
  return useSyncExternalStore(pendingImportFile.subscribe, pendingImportFile.get, pendingImportFile.get);
}
