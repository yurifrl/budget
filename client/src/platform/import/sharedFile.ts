/**
 * A statement file another app handed to this one (iOS share sheet / "Open
 * in"), held until the import page can take it. Memory only: the URL carries
 * a route, never the content, and the file survives sign-in and the choice of
 * a budget because nothing here depends on either.
 */

import type { PickedImportFile } from './pickImportFile';

export interface PendingImportFile {
  /** Tells two shares of the same file apart. */
  id: number;
  /** Base name for display and for the parser's extension routing. */
  name: string;
  read: () => Promise<PickedImportFile>;
}

export interface PendingFileStore {
  get(): PendingImportFile | null;
  /** Hold a file; a newer one replaces it. */
  offer(file: Omit<PendingImportFile, 'id'>): void;
  /** Hand the file over: returns it once, then the store is empty. */
  take(): PendingImportFile | null;
  subscribe(listener: () => void): () => void;
}

export function createPendingFileStore(): PendingFileStore {
  let current: PendingImportFile | null = null;
  let lastId = 0;
  const listeners = new Set<() => void>();
  const set = (next: PendingImportFile | null) => {
    current = next;
    for (const listener of [...listeners]) listener();
  };
  return {
    get: () => current,
    offer: (file) => set({ ...file, id: ++lastId }),
    take: () => {
      const taken = current;
      if (taken) set(null);
      return taken;
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

/** The app's one store: `app/+native-intent` runs outside React and DI. */
export const pendingImportFile = createPendingFileStore();

/** The route that takes a shared file. */
export const SHARED_FILE_ROUTE = '/import';

/** The file name in a `file://` URL ("extrato dezembro.csv"); null for any other URL. */
export function sharedFileName(url: string): string | null {
  if (!/^file:\/\//i.test(url)) return null;
  const last = url.replace(/[?#].*$/, '').split('/').pop() ?? '';
  if (!last) return null;
  try {
    return decodeURIComponent(last);
  } catch {
    // A stray "%" in the name: show it as it came.
    return last;
  }
}

/**
 * Where a system URL leads: a file URL is held in `store` and becomes the
 * import route; every other URL passes through unchanged.
 */
export function routeSystemUrl(
  url: string,
  store: Pick<PendingFileStore, 'offer'>,
  read: (url: string, name: string) => Promise<PickedImportFile>,
): string {
  const name = sharedFileName(url);
  if (name === null) return url;
  store.offer({ name, read: () => read(url, name) });
  return SHARED_FILE_ROUTE;
}
