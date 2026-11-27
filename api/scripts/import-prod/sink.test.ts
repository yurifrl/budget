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
import { assertLocalTarget, localContractDrift, planCounts, replaceBudget, tableStats, type TableStat } from './sink';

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

describe('assertLocalTarget (the write target guard)', () => {
  test('accepts the local dev and test databases, on the local machine only', () => {
    expect(() => assertLocalTarget('postgres://postgres:postgres@127.0.0.1:55432/budgetnew_dev', null)).not.toThrow();
    expect(() => assertLocalTarget('postgres://postgres:postgres@localhost:5432/budgetnew_test_abc123', null)).not.toThrow();
    // The container's VM address, documented in the runbook.
    expect(() => assertLocalTarget('postgres://postgres:postgres@192.168.65.2:5432/budgetnew_dev', null)).not.toThrow();
  });

  test('refuses any database that is not one of ours', () => {
    expect(() => assertLocalTarget('postgres://postgres:postgres@127.0.0.1:5432/postgres', null)).toThrow(
      /budgetnew_/,
    );
    expect(() => assertLocalTarget('postgres://postgres:postgres@127.0.0.1:5432/syscd_app', null)).toThrow(
      /budgetnew_/,
    );
  });

  test('refuses a host that is neither this machine nor the container VM', () => {
    expect(() => assertLocalTarget('postgres://postgres:postgres@db.example.com:5432/budgetnew_dev', null)).toThrow(
      /refusing to write/,
    );
  });

  test('refuses the replica itself, so a read source can never be the write target', () => {
    const replica = 'postgres://replica:pw@127.0.0.1:5433/budgetnew_dev';
    expect(() => assertLocalTarget(replica, replica)).toThrow(/is the replica itself/);
    // Same database on another port is a different server: allowed.
    expect(() =>
      assertLocalTarget('postgres://postgres:postgres@127.0.0.1:55432/budgetnew_dev', replica),
    ).not.toThrow();
  });
});

describe.skipIf(!dbReady)('the copy contract against the local schema', () => {
  test('every local column of every copied table is named by the contract', async () => {
    const client = await pool.connect();
    try {
      expect(await localContractDrift(client)).toEqual([]);
    } finally {
      client.release();
    }
  });

  test('replacing one budget leaves another budget’s rows and engine state alone', async () => {
    const other = 'b0000000-0000-4000-8000-0000000000aa';
    const otherUser = 'c0000000-0000-4000-8000-0000000000aa';
    const otherAccount = 'f0000000-0000-4000-8000-0000000000aa';
    const otherTxn = 'a3000000-0000-4000-8000-0000000000aa';
    const plan = buildPlan(snapshot());
    const client = await pool.connect();
    try {
      await client.query(
        `insert into public.users (id, email, name) values ($1, 'outro@example.test', 'Outro')
         on conflict (id) do nothing`,
        [otherUser],
      );
      await client.query(
        `insert into public.budgets (id, name, owner_user_id) values ($1, 'Outro', $2)
         on conflict (id) do nothing`,
        [other, otherUser],
      );
      await client.query(
        `insert into public.accounts (id, budget_id, name, type, account_group) values ($1, $2, 'Conta', 'checking', 'CASH')
         on conflict (id) do nothing`,
        [otherAccount, other],
      );
      await client.query(
        `insert into public.transactions (id, budget_id, account_id, date, amount) values ($1, $2, $3, '2026-11-01', -1000)
         on conflict (id) do nothing`,
        [otherTxn, other, otherAccount],
      );
      await client.query(
        `insert into public.transfer_marks (transaction_id, budget_id, state) values ($1, $2, 'dismissed')
         on conflict do nothing`,
        [otherTxn, other],
      );

      // The copy of the fixture's budget runs its whole delete pass over here.
      await replaceBudget(pool, plan);

      const kept = await client.query<{ n: number }>(
        `select count(*)::int as n from public.transfer_marks where budget_id = $1`,
        [other],
      );
      expect(kept.rows[0].n).toBe(1);
      const rows = await client.query<{ n: number }>(
        `select count(*)::int as n from public.transactions where budget_id = $1`,
        [other],
      );
      expect(rows.rows[0].n).toBe(1);
    } finally {
      await client.query('delete from public.budgets where id = $1', [other]);
      await client.query('delete from public.users where id = $1', [otherUser]);
      client.release();
    }
  });
});
