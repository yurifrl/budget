import { afterEach, describe, expect, test } from 'bun:test';

import { Container } from '@/platform/di/container';
import { Tokens } from '@/platform/di/tokens';
import type { KVStore } from '@/platform/storage/types';

import { categoryCreator } from './categoryCreator';
import { createAppStore } from './store';

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const CARDS = { id: 'cards', is_credit_card_payments: true, internal: true };
const NEW = { budgetId: 'b1', groups: [], sortOrder: 0 };

/** A server with only the card payments group. The first request of the kind in `silent` never answers; `late`: the server did it all the same. */
function serve(silent?: string, late = false) {
  const groups: { id: string; name?: string }[] = [CARDS];
  const categories: { id: string; name: string; group_id: string }[] = [];
  const calls: string[] = [];
  let left = silent;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const { pathname } = new URL(String(input));
    const kind = `${init?.method ?? 'GET'} ${pathname.split('/').pop()}`;
    calls.push(kind);
    const answers = kind !== left;
    if (!answers) left = undefined;
    if (init?.method === 'POST' && (answers || late)) {
      const body = JSON.parse(String(init.body));
      if (kind === 'POST groups') groups.push({ id: `made${groups.length}`, name: body.name });
      else categories.push({ id: `c${categories.length + 1}`, name: body.name, group_id: body.group_id });
    }
    if (!answers) return new Promise(() => {});
    const list = kind.endsWith('groups') ? groups : categories;
    return Response.json(kind.startsWith('GET') ? list : list.at(-1));
  }) as unknown as typeof fetch;

  const container = new Container();
  container.registerValue(Tokens.Config, { apiUrl: 'http://api.test', connectionsProvider: 'pluggy' });
  container.registerValue(Tokens.Storage, { get: async () => null, set: async () => {}, remove: async () => {} } as unknown as KVStore);
  return { calls, groups, categories, create: categoryCreator(createAppStore(container, { listeners: false }).dispatch, 50) };
}

describe('categoryCreator', () => {
  test('two at once share the one group that is made', async () => {
    const { calls, create } = serve();
    const made = await Promise.all([create({ ...NEW, name: 'a' }), create({ ...NEW, name: 'b' })]);
    expect(made.map((c) => c.group_id)).toEqual(['made1', 'made1']);
    expect(calls.filter((c) => c === 'POST groups')).toHaveLength(1);
  });

  for (const silent of ['GET groups', 'POST groups', 'POST categories']) {
    test(`${silent} that never answers: it rejects, sends nothing more, and the next one goes through`, async () => {
      const { calls, create } = serve(silent);
      const first = create({ ...NEW, name: 'a' });
      const next = create({ ...NEW, name: 'b' });
      // Not `.rejects`: bun waits for that one without looking at the test's own limit.
      expect(await first.then(() => 'made', (err: Error) => err.message)).toContain('too long');
      expect(calls.at(-1)).toBe(silent);
      expect(await next).toMatchObject({ name: 'b', group_id: 'made1' });
    }, 2_000);
  }

  for (const silent of ['POST groups', 'POST categories']) {
    test(`${silent} done by the server after the limit: a retry uses it`, async () => {
      const { groups, categories, create } = serve(silent, true);
      expect(await create({ ...NEW, name: 'a' }).then(() => 'made', () => 'failed')).toBe('failed');
      expect(await create({ ...NEW, name: 'a' })).toMatchObject({ name: 'a', group_id: 'made1' });
      expect([groups.length, categories.length]).toEqual([2, 1]);
    }, 2_000);
  }

  test('a category of that name elsewhere, or made without trouble, is no reason to reuse one', async () => {
    const { categories, create } = serve('POST categories');
    categories.push({ id: 'other', name: 'a', group_id: 'g9' });
    await create({ ...NEW, name: 'a' }).catch(() => undefined);
    expect((await create({ ...NEW, name: 'a' })).group_id).toBe('made1');
    await create({ ...NEW, name: 'a' });
    expect(categories.map((c) => c.group_id)).toEqual(['g9', 'made1', 'made1']);
  }, 2_000);
});
