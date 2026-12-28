import { describe, expect, test } from 'bun:test';

import { createPendingFileStore, routeSystemUrl, sharedFileName } from './sharedFile';

const read = async (url: string, name: string) => ({ name, text: url, bytes: new Uint8Array() });

describe('sharedFileName', () => {
  test('decodes the last segment of a file URL', () => {
    expect(sharedFileName('file:///private/var/mobile/Documents/Inbox/extrato%20dezembro.csv')).toBe('extrato dezembro.csv');
    expect(sharedFileName('file:///x/Inbox/31132424_01DEZ2026-1.csv')).toBe('31132424_01DEZ2026-1.csv');
  });

  test('a malformed escape does not throw', () => {
    expect(sharedFileName('file:///x/100%.csv')).toBe('100%.csv');
  });

  test('other URLs and directories are not files', () => {
    for (const url of ['budgetapp:///plan', 'https://budget.example/import', '/import', '', 'file:///x/']) {
      expect(sharedFileName(url)).toBeNull();
    }
  });
});

describe('routeSystemUrl', () => {
  test('a shared file is held and leads to the import page', async () => {
    const store = createPendingFileStore();
    const url = 'file:///x/Inbox/a%20b.csv';
    expect(routeSystemUrl(url, store, read)).toBe('/import');
    const held = store.take();
    expect(held?.name).toBe('a b.csv');
    expect(await held?.read()).toMatchObject({ name: 'a b.csv', text: url });
  });

  test('a deep link passes through and holds nothing', () => {
    const store = createPendingFileStore();
    expect(routeSystemUrl('budgetapp:///accounts?account=1', store, read)).toBe('budgetapp:///accounts?account=1');
    expect(store.get()).toBeNull();
  });
});

describe('createPendingFileStore', () => {
  const file = (name: string) => ({ name, read: () => read('', name) });

  test('hands a file over once and tells subscribers', () => {
    const store = createPendingFileStore();
    let calls = 0;
    const off = store.subscribe(() => calls++);
    store.offer(file('a.csv'));
    expect(store.get()?.name).toBe('a.csv');
    expect(store.take()?.name).toBe('a.csv');
    expect(store.take()).toBeNull();
    expect(calls).toBe(2);
    off();
    store.offer(file('b.csv'));
    expect(calls).toBe(2);
  });

  test('a newer share replaces the waiting one, and the same file twice is two shares', () => {
    const store = createPendingFileStore();
    store.offer(file('a.csv'));
    const first = store.get()?.id;
    store.offer(file('a.csv'));
    expect(store.get()?.id).not.toBe(first);
    store.offer(file('b.csv'));
    expect(store.take()?.name).toBe('b.csv');
  });
});
