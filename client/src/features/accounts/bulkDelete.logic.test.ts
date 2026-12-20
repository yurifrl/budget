import { describe, expect, test } from 'bun:test';

import { deleteEach, isAlreadyGone } from './bulkDelete.logic';

const tick = () => new Promise((r) => setTimeout(r, 1));

describe('deleteEach', () => {
  test('deletes every id with at most `limit` in flight', async () => {
    const ids = Array.from({ length: 150 }, (_, i) => `t${i}`);
    let inFlight = 0;
    let peak = 0;
    const done: string[] = [];
    const failed = await deleteEach(
      ids,
      async (id) => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await tick();
        inFlight -= 1;
        done.push(id);
      },
      4,
    );
    expect(failed).toEqual([]);
    expect(done.sort()).toEqual([...ids].sort());
    expect(peak).toBe(4);
  });

  test('returns the failed ids and keeps going after a failure', async () => {
    const failed = await deleteEach(['a', 'b', 'c', 'd'], async (id) => {
      await tick();
      if (id === 'b' || id === 'd') throw { status: 500 };
    });
    expect(failed).toEqual(['b', 'd']);
  });

  test('a 404 (already deleted, e.g. the other leg of a transfer) is not a failure', async () => {
    const failed = await deleteEach(['a', 'b'], async (id) => {
      if (id === 'a') throw { status: 404 };
    });
    expect(failed).toEqual([]);
  });

  test('no ids: nothing called', async () => {
    let calls = 0;
    expect(await deleteEach([], async () => { calls += 1; })).toEqual([]);
    expect(calls).toBe(0);
  });
});

describe('isAlreadyGone', () => {
  test('only a 404 status', () => {
    expect(isAlreadyGone({ status: 404 })).toBe(true);
    expect(isAlreadyGone({ status: 500 })).toBe(false);
    expect(isAlreadyGone({ status: 'FETCH_ERROR' })).toBe(false);
    expect(isAlreadyGone(null)).toBe(false);
  });
});
