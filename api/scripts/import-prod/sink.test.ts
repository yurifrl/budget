/**
 * Tests for the write side of the prod importer (`./sink`).
 *
 * The runbook's guarantee — "on a second run this list must be empty" — is that
 * the importer replaces one budget's rows, so the same production snapshot
 * imported twice leaves the local copy identical instead of adding a second
 * copy. These tests hold that guarantee against a real database: the delete
 * pass is scoped to what the plan owns, the insert pass writes the plan's rows
 * again, and nothing accumulates.
 *
 * The copy stays in the throwaway test database afterwards (a rerun replaces
 * it), exactly as the real importer's copy stays in the dev database.
 */
import { describe, expect, test } from 'bun:test';
import type { PoolClient } from 'pg';

import { pool } from '../../src/core/db';
import { dbReady } from '../../src/core/test-gate';

import { SIMPLE_TXN_ID, snapshot } from './fixture';
import { buildPlan, type ImportPlan } from './map';
import { planCounts, replaceBudget, tableStats, type TableStat } from './sink';

const stats = (client: PoolClient, plan: ImportPlan): Promise<Record<string, TableStat>> =>
  tableStats(client, plan);

describe.skipIf(!dbReady)('replaceBudget (the prod importer write side)', () => {
  const plan = buildPlan(snapshot());

  test('the same snapshot imported twice leaves the same rows, with the same content', async () => {
    const client = await pool.connect();
    try {
      // Every table the plan carries is written with its own rows: the run is
      // complete before the second one can be compared against it.
      expect(await replaceBudget(pool, plan)).toEqual(planCounts(plan));
      const first = await stats(client, plan);

      // Second run: the delete pass clears exactly the plan's scope, so the
      // insert writes plan counts again — never plan counts times two.
      expect(await replaceBudget(pool, plan)).toEqual(planCounts(plan));
      expect(await stats(client, plan)).toEqual(first);
    } finally {
      client.release();
    }
  });

  test('a changed snapshot replaces the rows instead of adding a second copy', async () => {
    const edited = buildPlan(
      snapshot({
        transactions: snapshot().transactions.map((t) =>
          t.id === SIMPLE_TXN_ID ? { ...t, memo: 'editado' } : t,
        ),
      }),
    );
    const client = await pool.connect();
    try {
      await replaceBudget(pool, plan); // the unchanged copy is what the local DB holds
      const before = await stats(client, edited);

      await replaceBudget(pool, edited);
      const after = await stats(client, edited);

      // Replaced in place: still the plan's row count, new content.
      expect(after.transactions.rows).toBe(planCounts(edited).transactions ?? 0);
      expect(after.transactions.fingerprint).not.toBe(before.transactions.fingerprint);
      // Tables the edit does not touch are byte-for-byte what they were.
      expect(after.subtransactions).toEqual(before.subtransactions);
      expect(after.connection_transactions).toEqual(before.connection_transactions);
      expect(after.accounts).toEqual(before.accounts);
    } finally {
      client.release();
    }
  });
});
