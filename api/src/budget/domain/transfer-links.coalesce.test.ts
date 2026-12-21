import { describe, expect, test } from 'bun:test';

import { shareInFlight } from './transfer-links';

describe('shareInFlight', () => {
  test('overlapping calls with the same key run once and get the same value', async () => {
    const map = new Map<string, Promise<string>>();
    const gate = Promise.withResolvers<string>();
    let runs = 0;
    const run = () => {
      runs += 1;
      return gate.promise;
    };

    const a = shareInFlight(map, 'budget-1:2026-12-21', run);
    const b = shareInFlight(map, 'budget-1:2026-12-21', run);
    expect(a).toBe(b);
    expect(runs).toBe(1);

    gate.resolve('shared');
    expect(await a).toBe('shared');
    expect(await b).toBe('shared');
    expect(map.size).toBe(0);
  });

  test('a call after the first settled runs again', async () => {
    const map = new Map<string, Promise<number>>();
    let runs = 0;
    const run = async () => {
      runs += 1;
      return runs;
    };

    expect(await shareInFlight(map, 'budget-1:2026-12-21', run)).toBe(1);
    expect(await shareInFlight(map, 'budget-1:2026-12-21', run)).toBe(2);
    expect(runs).toBe(2);
    expect(map.size).toBe(0);
  });

  test('a rejection reaches every waiter and removes the key', async () => {
    const map = new Map<string, Promise<string>>();
    const gate = Promise.withResolvers<string>();
    let runs = 0;
    const run = () => {
      runs += 1;
      return gate.promise;
    };

    const a = shareInFlight(map, 'budget-1:2026-12-21', run);
    const b = shareInFlight(map, 'budget-1:2026-12-21', run);
    expect(runs).toBe(1);

    const error = new Error('matcher failed');
    gate.reject(error);
    await expect(a).rejects.toBe(error);
    await expect(b).rejects.toBe(error);
    expect(map.has('budget-1:2026-12-21')).toBe(false);

    expect(await shareInFlight(map, 'budget-1:2026-12-21', async () => 'retried')).toBe('retried');
    expect(map.size).toBe(0);
  });

  test('different keys do not share', async () => {
    const map = new Map<string, Promise<string>>();
    const gateA = Promise.withResolvers<string>();
    const gateB = Promise.withResolvers<string>();
    let runs = 0;

    const a = shareInFlight(map, 'budget-1:2026-12-21', () => {
      runs += 1;
      return gateA.promise;
    });
    const b = shareInFlight(map, 'budget-2:2026-12-21', () => {
      runs += 1;
      return gateB.promise;
    });
    expect(a).not.toBe(b);
    expect(runs).toBe(2);

    gateA.resolve('A');
    gateB.resolve('B');
    expect(await a).toBe('A');
    expect(await b).toBe('B');
    expect(map.size).toBe(0);
  });
  test('a caller arriving after the join window starts its own run', async () => {
    const map = new Map<string, Promise<number>>();
    let runs = 0;
    const run = async () => {
      runs += 1;
      const mine = runs;
      await new Promise((resolve) => setTimeout(resolve, 60));
      return mine;
    };
    const a = shareInFlight(map, 'k', run, 10);
    await new Promise((resolve) => setTimeout(resolve, 30));
    const b = shareInFlight(map, 'k', run, 10);
    expect(await a).toBe(1);
    expect(await b).toBe(2);
    expect(runs).toBe(2);
  });
});
