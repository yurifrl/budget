/**
 * The replica source, end to end. A fake production database (this checkout's
 * own schema, its own data, reached over the same postgres client) stands in
 * for the real read-only replica: the snapshot is read through the same
 * read-only session the command uses, the plan is written to the preload's
 * throwaway local database, and every claim the command makes is checked here.
 *
 * The safety checks of the command live here too: the session cannot write,
 * a primary is refused, a replica older than this code fails, a local table the
 * allowlist does not know fails the run, and a user shared with another local
 * budget aborts before the first delete.
 */
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import pg from 'pg';

import { runMigrations } from '../../src/core/migrate';

import { COPIED, LOCAL_CONNECTION_STATE, assertSchemaClassified } from './allowlist';
import { alignUsers, buildReplicaPlan } from './map';
import {
  localAccountBalances,
  planMismatches,
  publicTableNames,
  replaceBudget,
  tableStats,
} from './sink';
import {
  assertHostAllowed,
  connectReplica,
  readReplicaSnapshot,
  replicaBalances,
  replicaConfig,
  replicaTargetLabel,
  type ReplicaConfig,
} from './source-replica';

/* -------------------------------------------------------------------------- */
/* config: no database                                                         */
/* -------------------------------------------------------------------------- */

const passwordFile = (password: string): string => {
  const dir = mkdtempSync(join(tmpdir(), 'budget-replica-'));
  const file = join(dir, 'prod-replica-password');
  writeFileSync(file, `${password}\n`, 'utf8');
  return file;
};

const ENV_KEYS = ['PROD_REPLICA_URL', 'PROD_REPLICA_PASSWORD_FILE'] as const;
const withEnv = <T>(values: Partial<Record<(typeof ENV_KEYS)[number], string>>, run: () => T): T => {
  const saved: Record<string, string | undefined> = {};
  for (const key of ENV_KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
    if (values[key] !== undefined) process.env[key] = values[key];
  }
  try {
    return run();
  } finally {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
};

describe('replica config', () => {
  it('a URL without a password takes it from the file, and nothing printed carries it', () => {
    const file = passwordFile('s3cret-pass');
    const config = withEnv(
      {
        PROD_REPLICA_URL: 'postgres://importer@127.0.0.1:55432/budgetnew_prod',
        PROD_REPLICA_PASSWORD_FILE: file,
      },
      () => replicaConfig(process.env),
    );
    // The password travels in the client config pg is handed, not in a URL: the
    // config object has no `connectionString` for pg to re-parse.
    expect(config.client).toMatchObject({
      host: '127.0.0.1',
      port: 55432,
      database: 'budgetnew_prod',
      user: 'importer',
      password: 's3cret-pass',
    });
    expect(config.client.connectionString).toBeUndefined();
    expect(config.passwordFile).toBe(file);
    expect(config.redacted).not.toContain('s3cret-pass');
    expect(config.redacted).toBe('importer@127.0.0.1:55432/budgetnew_prod');
  });

  it('a URL that already carries the password wins and the file is never read', () => {
    const config = withEnv(
      {
        PROD_REPLICA_URL: 'postgres://importer:inline@127.0.0.1:55432/budgetnew_prod',
        PROD_REPLICA_PASSWORD_FILE: '/nope/does-not-exist',
      },
      () => replicaConfig(process.env),
    );
    expect(config.passwordFile).toBeNull();
    expect(config.client.password).toBe('inline');
  });

  it('a missing password file fails with the path it looked for', () => {
    const run = (): ReplicaConfig =>
      withEnv(
        {
          PROD_REPLICA_URL: 'postgres://importer@127.0.0.1:55432/budgetnew_prod',
          PROD_REPLICA_PASSWORD_FILE: '/nope/does-not-exist',
        },
        () => replicaConfig(process.env),
      );
    expect(run).toThrow(/\/nope\/does-not-exist/);
  });

  it('a missing PROD_REPLICA_URL names the variable', () => {
    expect(() => withEnv({}, () => replicaConfig(process.env))).toThrow(/PROD_REPLICA_URL/);
  });

  it('a non-postgres URL is refused', () => {
    expect(() =>
      withEnv({ PROD_REPLICA_URL: 'https://example.test/db' }, () => replicaConfig(process.env)),
    ).toThrow(/postgres/);
  });

  it('refuses a host that is not loopback unless --allow-remote-host', () => {
    const config = withEnv(
      {
        PROD_REPLICA_URL: 'postgres://importer:pw@10.0.0.5:5432/budgetnew_prod',
      },
      () => replicaConfig(process.env),
    );
    expect(() => assertHostAllowed(config, false)).toThrow(/--allow-remote-host/);
    expect(() => assertHostAllowed(config, true)).not.toThrow();
  });

  it('allows the usual port-forward hosts', () => {
    for (const host of ['127.0.0.1', 'localhost', '[::1]']) {
      const config = withEnv(
        { PROD_REPLICA_URL: `postgres://importer:pw@${host}:55432/budgetnew_prod` },
        () => replicaConfig(process.env),
      );
      expect(() => assertHostAllowed(config, false)).not.toThrow();
    }
  });

  it('judges the host pg will dial, not the one the URL shows', () => {
    // `?host=` overrides the authority, so the credential would leave for prod.
    const viaQuery = withEnv(
      { PROD_REPLICA_URL: 'postgres://importer:pw@127.0.0.1:55432/budgetnew_prod?host=db.example.com' },
      () => replicaConfig(process.env),
    );
    expect(() => assertHostAllowed(viaQuery, false)).toThrow(/--allow-remote-host/);

    // A URL that names no host takes pg's own fallback, `PGHOST`.
    const viaEnv = withEnv(
      { PROD_REPLICA_URL: 'postgres://importer:pw@/budgetnew_prod' },
      () => replicaConfig({ ...process.env, PGHOST: 'db.example.com' }),
    );
    expect(() => assertHostAllowed(viaEnv, false)).toThrow(/--allow-remote-host/);

    // A unix socket is not a loopback network host either.
    const socket = withEnv(
      { PROD_REPLICA_URL: 'postgres://importer:pw@/budgetnew_prod?host=/var/run/postgresql' },
      () => replicaConfig(process.env),
    );
    expect(() => assertHostAllowed(socket, false)).toThrow(/--allow-remote-host/);
  });

  it('refuses a query key that would override the session options', () => {
    // pg merges `parse(connectionString)` over the config it is given, so
    // `?options=` would replace the read-only/statement_timeout settings. The
    // command therefore builds the client from resolved fields and accepts only
    // the keys that name where and how to connect (never a session option).
    for (const query of [
      'options=-c%20default_transaction_read_only%3Doff',
      'statement_timeout=0',
      'application_name=elsewhere',
      'target_session_attrs=read-write',
    ]) {
      expect(() =>
        withEnv(
          { PROD_REPLICA_URL: `postgres://importer:pw@127.0.0.1:55432/budgetnew_prod?${query}` },
          () => replicaConfig(process.env),
        ),
      ).toThrow(/does not accept/);
    }
    const allowed = withEnv(
      { PROD_REPLICA_URL: 'postgres://importer:pw@127.0.0.1:55432/budgetnew_prod?sslmode=require' },
      () => replicaConfig(process.env),
    );
    expect(allowed.client.ssl).toBeDefined();
    expect(allowed.client.options).toBeUndefined();
  });

  it('a URL fragment never mangles the database name', () => {
    // `#frag` is dropped by the parser pg uses, so the run connects to the bare
    // database instead of a database literally named `budgetnew_prod#ignored`.
    const config = withEnv(
      { PROD_REPLICA_URL: 'postgres://importer:pw@127.0.0.1:55432/budgetnew_prod#ignored' },
      () => replicaConfig(process.env),
    );
    expect(config.client.database).toBe('budgetnew_prod');
    expect(config.target.database).toBe('budgetnew_prod');
    expect(() => assertHostAllowed(config, false)).not.toThrow();
  });

  it('reads no credential but the password file', () => {
    const source = readFileSync(join(import.meta.dir, 'source-replica.ts'), 'utf8');
    for (const forbidden of ['getAccessToken', 'credentials.json', 'createApiClient', 'child_process', '1password']) {
      expect(source).not.toContain(forbidden);
    }
  });
});

/* -------------------------------------------------------------------------- */
/* the fake production database                                                */
/* -------------------------------------------------------------------------- */

const LOCAL_URL = process.env.DATABASE_URL ?? '';
const ISOLATED = process.env.BUDGET_TEST_DB_ISOLATED === '1';

const withDatabase = (url: string, name: string): string => {
  const parsed = new URL(url);
  parsed.pathname = `/${name}`;
  return parsed.toString();
};
const databaseName = (url: string): string => new URL(url).pathname.slice(1);

const BUDGET_A = 'b0000000-0000-4000-8000-000000000001';
const BUDGET_B = 'b0000000-0000-4000-8000-000000000002';
const USER_OWNER = 'c0000000-0000-4000-8000-000000000001';
const USER_PARTNER = 'c0000000-0000-4000-8000-000000000002';
const USER_UNRELATED = 'c0000000-0000-4000-8000-000000000003';
const GROUP = 'd0000000-0000-4000-8000-000000000001';
const BUNDLE = 'd0000000-0000-4000-8000-000000000002';
const CATEGORY_LIVE = 'e0000000-0000-4000-8000-000000000001';
const CATEGORY_DELETED = 'e0000000-0000-4000-8000-000000000002';
const ACCOUNT_LIVE = 'f0000000-0000-4000-8000-000000000001';
const ACCOUNT_DELETED = 'f0000000-0000-4000-8000-000000000002';
const ACCOUNT_OTHER_BUDGET = 'f0000000-0000-4000-8000-000000000003';
const PAYEE_LIVE = 'a1000000-0000-4000-8000-000000000001';
const PAYEE_DELETED = 'a1000000-0000-4000-8000-000000000002';
const CONNECTION = 'a2000000-0000-4000-8000-000000000001';
const TXN_LIVE = 'a3000000-0000-4000-8000-000000000001';
const TXN_DELETED = 'a3000000-0000-4000-8000-000000000002';
const TXN_OTHER_BUDGET = 'a3000000-0000-4000-8000-000000000003';
const SUBTXN = 'a4000000-0000-4000-8000-000000000001';
const REPEAT = 'a5000000-0000-4000-8000-000000000001';
const SCHEDULED = 'a6000000-0000-4000-8000-000000000001';
const TARGET = 'a7000000-0000-4000-8000-000000000001';
const RULE = 'a8000000-0000-4000-8000-000000000001';
const LOCATION = 'a9000000-0000-4000-8000-000000000001';

const FIXTURES = `
insert into public.users (id, email, name) values
  ('${USER_OWNER}',   'prod-owner@example.test',   'Prod Owner'),
  ('${USER_PARTNER}', 'prod-partner@example.test', 'Prod Partner'),
  ('${USER_UNRELATED}', 'prod-nobody@example.test', 'Prod Nobody');

insert into public.budgets (id, name, owner_user_id, revision) values
  ('${BUDGET_A}', 'Casa',     '${USER_OWNER}', 7),
  ('${BUDGET_B}', 'Trabalho', '${USER_OWNER}', 3);

insert into public.budget_members (budget_id, user_id) values
  ('${BUDGET_A}', '${USER_OWNER}'),
  ('${BUDGET_A}', '${USER_PARTNER}'),
  ('${BUDGET_B}', '${USER_OWNER}');

insert into public.category_groups (id, budget_id, name, sort_order) values
  ('${GROUP}', '${BUDGET_A}', 'Vida', 1);

insert into public.category_bundles (id, budget_id, group_id, name) values
  ('${BUNDLE}', '${BUDGET_A}', '${GROUP}', 'Essenciais');

insert into public.categories (id, budget_id, group_id, bundle_id, name, deleted) values
  ('${CATEGORY_LIVE}',    '${BUDGET_A}', '${GROUP}', '${BUNDLE}', 'Mercado', false),
  ('${CATEGORY_DELETED}', '${BUDGET_A}', '${GROUP}', null,        'Lazer',   true);

insert into public.connections (id, user_id, provider, external_id, status) values
  ('${CONNECTION}', '${USER_OWNER}', 'pluggy', 'item-prod-1', 'connected');

insert into public.accounts
  (id, budget_id, name, type, account_group, on_budget, cleared_balance, uncleared_balance,
   deleted, connection_id, external_account_id, institution, user_id, currency, transfer_payee_id)
values
  ('${ACCOUNT_LIVE}',    '${BUDGET_A}', 'Conta', 'checking', 'CASH', true, 123400, 500, false,
   '${CONNECTION}', 'ext-1', 'Banco', '${USER_OWNER}', 'BRL', null),
  ('${ACCOUNT_DELETED}', '${BUDGET_A}', 'Velha', 'savings',  'CASH', true,      0,   0, true,
   null, null, null, null, 'BRL', null),
  ('${ACCOUNT_OTHER_BUDGET}', '${BUDGET_B}', 'Trabalho', 'checking', 'CASH', true, 5000, 0, false,
   null, null, null, null, 'BRL', null);

insert into public.payees (id, budget_id, name, deleted) values
  ('${PAYEE_LIVE}',    '${BUDGET_A}', 'Mercado Livre', false),
  ('${PAYEE_DELETED}', '${BUDGET_A}', 'Antigo',        true);

-- The account <-> payee cycle, both sides set, as production has it.
update public.accounts set transfer_payee_id = '${PAYEE_LIVE}' where id = '${ACCOUNT_LIVE}';
update public.payees   set transfer_account_id = '${ACCOUNT_LIVE}' where id = '${PAYEE_LIVE}';

insert into public.payee_renaming_rules (id, budget_id, payee_id, match_type, condition, seq)
overriding system value values
  ('${RULE}', '${BUDGET_A}', '${PAYEE_LIVE}', 'contains', 'mercad', 1);

insert into public.payee_locations (id, budget_id, payee_id, latitude, longitude) values
  ('${LOCATION}', '${BUDGET_A}', '${PAYEE_LIVE}', '-23.55', '-46.63');

insert into public.transfer_payee_former_names (payee_id, budget_id, name) values
  ('${PAYEE_LIVE}', '${BUDGET_A}', 'Mercado Antigo');

insert into public.txn_repeat_rules
  (id, budget_id, account_id, payee_id, category_id, amount, frequency, next_due_date) values
  ('${REPEAT}', '${BUDGET_A}', '${ACCOUNT_LIVE}', '${PAYEE_LIVE}', '${CATEGORY_LIVE}',
   -4500, 'monthly', '2026-12-01');

insert into public.scheduled_transactions
  (id, budget_id, account_id, date_first, date_next, frequency, amount, payee_id, category_id) values
  ('${SCHEDULED}', '${BUDGET_A}', '${ACCOUNT_LIVE}', '2026-11-01', '2026-12-01', 'monthly',
   -4500, '${PAYEE_LIVE}', '${CATEGORY_LIVE}');

insert into public.scheduled_subtransactions
  (id, budget_id, scheduled_transaction_id, amount, memo) values
  ('${SUBTXN}', '${BUDGET_A}', '${SCHEDULED}', -4500, 'parcela');

insert into public.transactions
  (id, budget_id, account_id, date, category_id, memo, cleared, approved, amount, payee_id,
   deleted, repeat_rule_id, import_id, import_payee_name) values
  ('${TXN_LIVE}',    '${BUDGET_A}', '${ACCOUNT_LIVE}', '2026-11-01', '${CATEGORY_LIVE}',
   'compra', 'cleared', true, -4500, '${PAYEE_LIVE}', false, '${REPEAT}', 'pluggy:ext-tx-1', 'MERCADO'),
  ('${TXN_DELETED}', '${BUDGET_A}', '${ACCOUNT_LIVE}', '2026-11-02', '${CATEGORY_LIVE}',
   'apagada', 'cleared', true, -9900, '${PAYEE_LIVE}', true, null, null, null),
  -- Another budget of the same production database: must not be read.
  ('${TXN_OTHER_BUDGET}', '${BUDGET_B}', '${ACCOUNT_OTHER_BUDGET}', '2026-11-03', null,
   'outro orçamento', 'cleared', true, -100, null, false, null, null, null);

insert into public.subtransactions
  (id, budget_id, transaction_id, amount, memo, payee_id, category_id) values
  ('${SUBTXN}', '${BUDGET_A}', '${TXN_LIVE}', -4500, 'item', '${PAYEE_LIVE}', '${CATEGORY_LIVE}');

insert into public.connection_transactions
  (transaction_id, provider, external_transaction_id, budget_id, bank_text, raw_payload, blocked) values
  ('${TXN_LIVE}', 'pluggy', 'ext-tx-1', '${BUDGET_A}', 'COMPRA MERCADO', '{"id":"ext-tx-1"}', false);

insert into public.connection_account_backfill (account_id, cursor, before_date, rows_pulled) values
  ('${ACCOUNT_LIVE}', 'cursor-1', '2026-01-01', 42);

insert into public.transfer_links
  (transaction_id, budget_id, peer_transaction_id, method, created_mirror) values
  ('${TXN_LIVE}', '${BUDGET_A}', '${TXN_DELETED}', 'user', false);

insert into public.transfer_marks (transaction_id, budget_id, state) values
  ('${TXN_LIVE}', '${BUDGET_A}', 'dismissed');

insert into public.transfer_hints (transaction_id, budget_id, account_id) values
  ('${TXN_LIVE}', '${BUDGET_A}', '${ACCOUNT_LIVE}');

insert into public.category_targets (id, budget_id, category_id, kind, amount_cents) values
  ('${TARGET}', '${BUDGET_A}', '${CATEGORY_LIVE}', 'monthly', 90000);


insert into public.assignments (budget_id, month, category_id, budgeted) values
  ('${BUDGET_A}', '2026-11-01', '${CATEGORY_LIVE}', 100000);

insert into public.month_notes (budget_id, month, note) values
  ('${BUDGET_A}', '2026-11-01', 'novembro');

insert into public.category_notes (budget_id, category_id, month, note) values
  ('${BUDGET_A}', '${CATEGORY_LIVE}', '2026-11-01', 'nota');

insert into public.categorize_settings (budget_id, confidence_threshold) values
  ('${BUDGET_A}', 0.55);

insert into public.categorize_attempts
  (transaction_id, budget_id, outcome, input_fingerprint, attempts) values
  ('${TXN_LIVE}', '${BUDGET_A}', 'accepted', 'fp-1', 1);

insert into public.categorize_decisions
  (transaction_id, budget_id, category_id, kind) values
  ('${TXN_LIVE}', '${BUDGET_A}', '${CATEGORY_LIVE}', 'accept');

insert into public.categorize_transfer_refusals
  (transaction_id, budget_id, transfer_account_id) values
  ('${TXN_LIVE}', '${BUDGET_A}', '${ACCOUNT_LIVE}');

insert into public.category_suggestions
  (transaction_id, budget_id, rank, category_id, confidence, source) values
  ('${TXN_LIVE}', '${BUDGET_A}', 1, '${CATEGORY_LIVE}', 0.91, 'jev');
`;

let prodPool: pg.Pool | null = null;
let prodUrl = '';
let localPool: pg.Pool | null = null;

const prodClient = (): pg.Client =>
  new pg.Client({ connectionString: prodUrl, application_name: 'budget-import-prod-test' });

const replicaOfProd = (): ReplicaConfig => ({ ...replicaConfig({ PROD_REPLICA_URL: prodUrl }) });

describe.skipIf(!ISOLATED)('replica source', () => {
  beforeAll(async () => {
    const name = `${databaseName(LOCAL_URL)}_prod`;
    const maintenance = new pg.Client({ connectionString: withDatabase(LOCAL_URL, 'postgres') });
    await maintenance.connect();
    try {
      await maintenance.query(`drop database if exists ${name} with (force)`);
      await maintenance.query(`create database ${name}`);
    } finally {
      await maintenance.end();
    }
    prodUrl = withDatabase(LOCAL_URL, name);
    prodPool = new pg.Pool({ connectionString: prodUrl, max: 4 });
    // 0010 rewrites the seeded Casa budget, which a schema-only database has no
    // row for: record it as applied and migrate the rest, the way
    // core/migrate.test.ts builds a fresh database.
    const fresh = await prodPool.connect();
    try {
      await fresh.query('create table if not exists schema_migrations (filename text primary key, applied_at timestamptz not null default now())');
      await fresh.query("insert into schema_migrations (filename) values ('0010_ynab_parity_plan_data.sql') on conflict do nothing");
    } finally {
      fresh.release();
    }
    await runMigrations(prodPool);
    const seed = await prodPool.connect();
    try {
      await seed.query(FIXTURES);
    } finally {
      seed.release();
    }
    localPool = new pg.Pool({ connectionString: LOCAL_URL, max: 4 });
  }, 120_000);

  afterAll(async () => {
    await prodPool?.end();
    await localPool?.end();
    if (prodUrl === '') return;
    const maintenance = new pg.Client({ connectionString: withDatabase(LOCAL_URL, 'postgres') });
    await maintenance.connect();
    try {
      await maintenance.query(`drop database if exists ${databaseName(prodUrl)} with (force)`);
    } finally {
      await maintenance.end();
    }
  }, 60_000);

  it('the session is read-only: a write on production fails', async () => {
    const session = await connectReplica(replicaOfProd(), { allowPrimary: true });
    try {
      const write = session.client.query('delete from public.transactions');
      await expect(write).rejects.toThrow(/read-only/i);
    } finally {
      await session.close();
    }
  });

  it('refuses a server that is not a replica unless --allow-primary', async () => {
    await expect(connectReplica(replicaOfProd())).rejects.toThrow(/replica|--allow-primary/i);
  });

  it('reads one snapshot: every allowlisted table, in insert order, only this budget', async () => {
    const session = await connectReplica(replicaOfProd(), { allowPrimary: true });
    try {
      const snapshot = await readReplicaSnapshot(session.client, BUDGET_A);
      expect(snapshot.budgetId).toBe(BUDGET_A);
      expect(snapshot.budgetName).toBe('Casa');
      // `revision::int`, read from production's own row, not a string.
      const revision = await prodPool!.query<{ revision: number }>(
        'select revision::int as revision from public.budgets where id = $1',
        [BUDGET_A],
      );
      expect(snapshot.budgetRevision).toBe(revision.rows[0].revision);
      expect(snapshot.tables.map((t) => t.table)).toEqual(COPIED.map((t) => t.table));

      const rowsOf = (table: string): ReadonlyArray<Record<string, unknown>> =>
        snapshot.tables.find((t) => t.table === table)?.rows ?? [];
      expect(rowsOf('transactions').map((r) => r.id).sort()).toEqual([TXN_LIVE, TXN_DELETED].sort());
      expect(rowsOf('accounts')).toHaveLength(2);

      // The people the copied rows reference, and nobody else.
      expect(snapshot.users.map((u) => u.id).sort()).toEqual([USER_OWNER, USER_PARTNER].sort());
    } finally {
      await session.close();
    }
  });

  it('connects with the session options intact, whatever the URL carried', async () => {
    // The client is built from resolved fields, never from the URL, so a query
    // key or a fragment cannot reach pg's own option handling.
    const config = replicaConfig({ PROD_REPLICA_URL: `${prodUrl}#frag` });
    expect(config.client.connectionString).toBeUndefined();
    const session = await connectReplica(config, { allowPrimary: true });
    try {
      const state = await session.client.query<{ read_only: string; timeout: string }>(
        `select current_setting('transaction_read_only') as read_only,
                current_setting('statement_timeout') as timeout`,
      );
      expect(state.rows[0].read_only).toBe('on');
      expect(state.rows[0].timeout).not.toBe('0');
    } finally {
      await session.close();
    }
  });

  it('fails instead of copying when the replica is older than this importer', async () => {
    // Renamed on a writable connection: the import session itself is read-only.
    await prodPool!.query('alter table public.transfer_marks rename to transfer_marks_old');
    try {
      const session = await connectReplica(replicaOfProd(), { allowPrimary: true });
      try {
        await expect(readReplicaSnapshot(session.client, BUDGET_A)).rejects.toThrow(/transfer_marks/);
      } finally {
        await session.close();
      }
    } finally {
      await prodPool!.query('alter table public.transfer_marks_old rename to transfer_marks');
    }
  });

  it('copies the budget verbatim, including deleted rows, bank rows and engine state', async () => {
    const session = await connectReplica(replicaOfProd(), { allowPrimary: true });
    let plan;
    try {
      const snapshot = alignUsers(await readReplicaSnapshot(session.client, BUDGET_A), []);
      plan = buildReplicaPlan(snapshot.snapshot);
    } finally {
      await session.close();
    }
    expect(plan.users.map((u) => u.id)).toHaveLength(2);

    await replaceBudget(localPool!, plan);
    const db = await localPool!.connect();
    try {
      const local = async (sql: string, params: unknown[] = []): Promise<Record<string, unknown>[]> =>
        (await db.query(sql, params)).rows as Record<string, unknown>[];

      // Every planned cell, in every planned table, is in the local database.
      expect(await planMismatches(db, plan)).toEqual([]);

      // Rows the API hides are here, with their values.
      const deleted = await local('select amount, deleted from public.transactions where id = $1', [TXN_DELETED]);
      expect(deleted).toEqual([{ amount: -9900, deleted: true }]);
      const deletedAccount = await local('select deleted from public.accounts where id = $1', [ACCOUNT_DELETED]);
      expect(deletedAccount).toEqual([{ deleted: true }]);
      const deletedPayee = await local('select deleted from public.payees where id = $1', [PAYEE_DELETED]);
      expect(deletedPayee).toEqual([{ deleted: true }]);

      // The bank side of the register.
      const bank = await local(
        'select provider, external_transaction_id, bank_text, raw_payload from public.connection_transactions where transaction_id = $1',
        [TXN_LIVE],
      );
      expect(bank).toEqual([
        { provider: 'pluggy', external_transaction_id: 'ext-tx-1', bank_text: 'COMPRA MERCADO', raw_payload: { id: 'ext-tx-1' } },
      ]);
      expect(await local('select cursor from public.connection_account_backfill where account_id = $1', [ACCOUNT_LIVE])).toEqual([
        { cursor: 'cursor-1' },
      ]);

      // The matcher and the categorize engine.
      expect(await local('select state from public.transfer_marks where transaction_id = $1', [TXN_LIVE])).toEqual([
        { state: 'dismissed' },
      ]);
      expect(await local('select method from public.transfer_links where transaction_id = $1', [TXN_LIVE])).toEqual([
        { method: 'user' },
      ]);
      expect(await local('select confidence_threshold::numeric(3,2)::float8 as t from public.categorize_settings where budget_id = $1', [BUDGET_A])).toEqual([
        { t: 0.55 },
      ]);
      expect(await local('select kind from public.categorize_decisions where transaction_id = $1', [TXN_LIVE])).toEqual([
        { kind: 'accept' },
      ]);
      expect(await local('select outcome from public.categorize_attempts where transaction_id = $1', [TXN_LIVE])).toEqual([
        { outcome: 'accepted' },
      ]);
      expect(await local('select source from public.category_suggestions where transaction_id = $1', [TXN_LIVE])).toEqual([
        { source: 'jev' },
      ]);
      expect(await local('select transfer_account_id from public.categorize_transfer_refusals where transaction_id = $1', [TXN_LIVE])).toEqual([
        { transfer_account_id: ACCOUNT_LIVE },
      ]);

      // The account <-> payee cycle came back on both sides.
      expect(await local('select transfer_payee_id from public.accounts where id = $1', [ACCOUNT_LIVE])).toEqual([
        { transfer_payee_id: PAYEE_LIVE },
      ]);
      expect(await local('select transfer_account_id from public.payees where id = $1', [PAYEE_LIVE])).toEqual([
        { transfer_account_id: ACCOUNT_LIVE },
      ]);

      // The bank link is copied dark: nothing may poll or sync it locally.
      expect(
        await local('select status, status_message, next_poll_at, poll_failures from public.connections where id = $1', [
          CONNECTION,
        ]),
      ).toEqual([
        {
          status: 'disconnected',
          status_message: LOCAL_CONNECTION_STATE.status_message,
          next_poll_at: null,
          poll_failures: 0,
        },
      ]);
      // No row of the other production budget.
      expect(await local('select count(*)::int as n from public.transactions where budget_id = $1', [BUDGET_B])).toEqual([{ n: 0 }]);
      expect(await local('select count(*)::int as n from public.budgets where id = $1', [BUDGET_B])).toEqual([{ n: 0 }]);

      // The numbers the app derives from: stored balance == the copy's rows.
      const balances = await localAccountBalances(db, BUDGET_A);
      expect(balances.map((b) => ({ id: b.id, stored: b.stored, fromTransactions: b.fromTransactions }))).toEqual([
        { id: ACCOUNT_LIVE, stored: 123900, fromTransactions: -4500 },
      ]);
    } finally {
      db.release();
    }
  });

  it('a second run leaves the copy byte-identical', async () => {
    const session = await connectReplica(replicaOfProd(), { allowPrimary: true });
    let plan;
    try {
      plan = buildReplicaPlan(alignUsers(await readReplicaSnapshot(session.client, BUDGET_A), []).snapshot);
    } finally {
      await session.close();
    }
    const db = await localPool!.connect();
    try {
      // Self-contained: the copy under test is written here, not by another test.
      await replaceBudget(localPool!, plan);
      const before = await tableStats(db, plan);
      await replaceBudget(localPool!, plan);
      const after = await tableStats(db, plan);
      expect(after).toEqual(before);
      expect(await planMismatches(db, plan)).toEqual([]);
    } finally {
      db.release();
    }
  });

  it('a local table outside the allowlist fails before anything is written', async () => {
    const db = await localPool!.connect();
    try {
      await db.query('create table if not exists public.allowlist_probe (id int primary key)');
      try {
        const tables = await publicTableNames(db);
        expect(() => assertSchemaClassified(tables)).toThrow(/allowlist_probe/);
      } finally {
        await db.query('drop table if exists public.allowlist_probe');
      }
      expect(() => assertSchemaClassified(['users', 'budgets'])).toThrow(/missing from the local schema/);
    } finally {
      db.release();
    }
  });

  it('a user shared with another local budget aborts before the first delete', async () => {
    const session = await connectReplica(replicaOfProd(), { allowPrimary: true });
    let plan;
    try {
      plan = buildReplicaPlan(alignUsers(await readReplicaSnapshot(session.client, BUDGET_A), []).snapshot);
    } finally {
      await session.close();
    }
    const db = await localPool!.connect();
    const other = 'b0000000-0000-4000-8000-0000000000ff';
    try {
      // The copy exists first, so "nothing was deleted" has something to check.
      await replaceBudget(localPool!, plan);
      await db.query("insert into public.budgets (id, name, owner_user_id) values ($1, 'Outro', $2)", [other, USER_OWNER]);
      try {
        await expect(replaceBudget(localPool!, plan)).rejects.toThrow(/shared with other local budgets/);
        const still = await db.query<{ n: number }>(
          'select count(*)::int as n from public.transactions where budget_id = $1',
          [BUDGET_A],
        );
        expect(still.rows[0].n).toBe(2);
      } finally {
        await db.query('delete from public.budgets where id = $1', [other]);
      }
    } finally {
      db.release();
    }
  });
});
