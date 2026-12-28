import { expect, test } from 'bun:test';

import { MemoryKVStore } from '@/platform/storage/memory';
import { createLastImportAccountStore } from './last-account-store';

test('remembers one account per format and budget', async () => {
  const store = createLastImportAccountStore(new MemoryKVStore());
  expect(await store.load('b1', 'contabilizei')).toBeNull();
  await store.save('b1', 'contabilizei', 'a1');
  await store.save('b1', 'contabilizei', 'a2');
  expect(await store.load('b1', 'contabilizei')).toBe('a2');
  expect(await store.load('b1', 'nubank-conta')).toBeNull();
  expect(await store.load('b2', 'contabilizei')).toBeNull();
});
