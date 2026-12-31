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

import { CONNECTION_ID, SIMPLE_TXN_ID, snapshot } from './fixture';
import { COPIED, COPIED_BY_TABLE, USERS_TABLE, assertSchemaClassified } from './allowlist';
import { buildPlan, type ImportPlan } from './map';
import { assertLocalTarget, localContractDrift, planCounts, publicTableNames, replaceBudget, tableStats, type TableStat } from './sink';
import { resolveTarget } from './target';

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
    const replica = resolveTarget('postgres://replica:pw@127.0.0.1:5433/budgetnew_dev', {});
    expect(() => assertLocalTarget('postgres://postgres:postgres@127.0.0.1:5433/budgetnew_dev', replica, {})).toThrow(
      /replica is read, never written/,
    );
    // `localhost`, `127.0.0.1` and `::1` are one machine: same port, same server.
    expect(() => assertLocalTarget('postgres://postgres:postgres@localhost:5433/budgetnew_dev', replica, {})).toThrow(
      /replica is read, never written/,
    );
    // Same database name on another port is a different server: allowed.
    expect(() =>
      assertLocalTarget('postgres://postgres:postgres@127.0.0.1:55432/budgetnew_dev', replica, {}),
    ).not.toThrow();
    // Another database on the same server is another database: allowed (the
    // fake-replica smoke run puts both on the one test server).
    expect(() =>
      assertLocalTarget('postgres://postgres:postgres@127.0.0.1:5433/budgetnew_smoke_dev', replica, {}),
    ).not.toThrow();
  });

  test('refuses a unix socket, which names no server the guard can judge', () => {
    expect(() => assertLocalTarget('postgres:///budgetnew_dev?host=/var/run/postgresql', null, {})).toThrow(
      /unix socket/,
    );
  });

  test('sees a `?port=` override move the server', () => {
    expect(() =>
      assertLocalTarget(
        'postgres://postgres:postgres@127.0.0.1:55432/budgetnew_dev?port=5433',
        resolveTarget('postgres://replica:pw@127.0.0.1:5433/budgetnew_dev', {}),
        {},
      ),
    ).toThrow(/replica is read, never written/);
  });

  test('sees a `?host=` override send the credential off this machine', () => {
    expect(() =>
      assertLocalTarget(
        'postgres://postgres:postgres@127.0.0.1:5432/budgetnew_dev?host=prod.example.com',
        null,
        {},
      ),
    ).toThrow(/refusing to write/);
  });

  test('refuses a DATABASE_URL query key it does not understand', () => {
    // The write pool is built from the same resolved config, so a `?options=`
    // here would reach the write session; the guard refuses it instead.
    expect(() =>
      assertLocalTarget(
        'postgres://postgres:postgres@127.0.0.1:55432/budgetnew_dev?options=-c%20synchronous_commit%3Doff',
        null,
        {},
      ),
    ).toThrow(/does not accept/);
  });

  test('takes PGHOST / PGPORT / PGDATABASE the way pg does when the URL omits them', () => {
    // The URL names no host, so pg dials PGHOST — the guard has to judge that.
    expect(() => assertLocalTarget('postgres://postgres@/budgetnew_dev', null, { PGHOST: 'db.example.com' })).toThrow(
      /refusing to write/,
    );
    expect(() => assertLocalTarget('postgres://postgres@/budgetnew_dev', null, {})).not.toThrow();
    expect(() => assertLocalTarget('postgres://postgres:postgres@127.0.0.1:5432', null, { PGDATABASE: 'prod' })).toThrow(
      /budgetnew_/,
    );
    expect(() =>
      assertLocalTarget('postgres://postgres:postgres@127.0.0.1/budgetnew_dev', null, { PGPORT: '5432' }),
    ).not.toThrow();
  });

  test('accepts IPv6 loopback, and reads a database name case-sensitively', () => {
    expect(() => assertLocalTarget('postgres://postgres:postgres@[::1]:55432/budgetnew_dev', null, {})).not.toThrow();
    expect(() =>
      assertLocalTarget('postgres://postgres:postgres@127.0.0.1:5432/BUDGETNEW_DEV', null, {}),
    ).toThrow(/budgetnew_/);
  });
});

describe.skipIf(!dbReady)('the copy contract against the local schema', () => {
  test('every table is copied, or skipped with a reason, and no entry names a table that is gone', async () => {
    const client = await pool.connect();
    try {
      // A new migration fails here until its table is classified in ./allowlist: `--source replica` refuses to run without.
      assertSchemaClassified(await publicTableNames(client));
    } finally {
      client.release();
    }
  });

  test('a copied column points only at rows the copy has by then', async () => {
    const { rows } = await pool.query<{ child: string; column: string; parent: string }>(
      `select child.relname as child, a.attname as "column", parent.relname as parent
         from pg_constraint c
         join pg_class child on child.oid = c.conrelid
         join pg_class parent on parent.oid = c.confrelid
         join pg_attribute a on a.attrelid = c.conrelid and a.attnum = any(c.conkey)
        where c.contype = 'f' and c.connamespace = 'public'::regnamespace and c.conrelid <> c.confrelid`,
    );
    const order = [USERS_TABLE, ...COPIED.map((t) => t.table)];
    const early = rows
      .filter(({ child, column }) => COPIED_BY_TABLE[child]?.columns.includes(column))
      .filter(({ child, parent }) => !order.includes(parent) || order.indexOf(parent) > order.indexOf(child))
      .map(({ child, column, parent }) => `${child}.${column} -> ${parent}`);
    // The accounts <-> payees cycle, which the sink fills in afterwards.
    expect(early).toEqual(['accounts.transfer_payee_id -> payees']);
  });

  test('every local column of every copied table is named by the contract', async () => {
    const client = await pool.connect();
    try {
      expect(await localContractDrift(client)).toEqual([]);
    } finally {
      client.release();
    }
  });

  test('replacing one budget leaves another budget’s rows and engine state alone', async () => {
    const other = 'b00000000aa';
    const otherUser = 'c00000000aa';
    const otherAccount = 'f00000000aa';
    const otherTxn = 'a30000000aa';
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

  test('refuses to unlink another local budget’s account from a copied connection', async () => {
    const other = 'b00000000ab';
    const otherUser = 'c00000000ab';
    const otherAccount = 'f00000000ab';
    const plan = buildPlan(snapshot());
    const client = await pool.connect();
    try {
      // The copy owns CONNECTION_ID; another budget's account points at it, so a
      // delete of the connection would null that account's link (SET NULL).
      await replaceBudget(pool, plan);
      await client.query(
        `insert into public.users (id, email, name) values ($1, 'conn@example.test', 'Conn')
         on conflict (id) do nothing`,
        [otherUser],
      );
      await client.query(
        `insert into public.budgets (id, name, owner_user_id) values ($1, 'Outro', $2)
         on conflict (id) do nothing`,
        [other, otherUser],
      );
      await client.query(
        `insert into public.accounts (id, budget_id, name, type, account_group, connection_id)
         values ($1, $2, 'Conta', 'checking', 'CASH', $3)
         on conflict (id) do nothing`,
        [otherAccount, other, CONNECTION_ID],
      );

      await expect(replaceBudget(pool, plan)).rejects.toThrow(/linked to accounts of other local budgets/);

      const kept = await client.query<{ connection_id: string | null }>(
        `select connection_id from public.accounts where id = $1`,
        [otherAccount],
      );
      expect(kept.rows[0].connection_id).toBe(CONNECTION_ID);
    } finally {
      await client.query('delete from public.accounts where id = $1', [otherAccount]);
      await client.query('delete from public.budgets where id = $1', [other]);
      await client.query('delete from public.users where id = $1', [otherUser]);
      client.release();
    }
  });
});
