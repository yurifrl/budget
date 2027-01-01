/** Migration 0033 drops the bank JSON (budget-wsl8), and stops as long as something is nowhere else. */
import { describe, expect, it } from 'bun:test';
import pg from 'pg';

import { PLUGGY_KEY_COLUMNS } from './connections/adapters/pluggy/columns';
import { fullPluggyObject, insertBankRow } from './connections/testing';
import { runMigrations } from './core/migrate';
import { dbReady } from './core/test-gate';
import { migrateUpTo, migrationSql, withFreshDatabase } from './core/test-migrations';

const DROP = '0033_drop_bank_json.sql';
const RECORD = 'bank-identity-backfill-all-3';
type Doc = 'raw_payload' | 'last_synced_payload' | 'metadata';

const jsonColumns = async (db: pg.Pool): Promise<number> =>
  (
    await db.query(
      `select 1 from information_schema.columns
        where table_schema = 'public' and (table_name, column_name) in
              (('connection_transactions', 'raw_payload'), ('connection_transactions', 'last_synced_payload'), ('transactions', 'metadata'))`,
    )
  ).rows.length;

interface Before {
  db: pg.Pool;
  budget: string;
  row: string;
  /** Stores the JSON of the row; null empties it. */
  put: (doc: Doc, json: unknown) => Promise<unknown>;
  /** What the start says when it refuses; null when it dropped the columns. */
  refusal: () => Promise<string | null>;
}

/** The database of the release before, filled on record, with one budget and one bank row without any value in its columns. */
async function before(fn: (at: Before) => Promise<void>): Promise<void> {
  await withFreshDatabase(async (db) => {
    await migrateUpTo(db, DROP);
    const one = async (sql: string, values: unknown[]) => (await db.query<{ id: string }>(sql, values)).rows[0]!.id;
    const user = await one("insert into users (email) values ('drop@migrate.test') returning id", []);
    const budget = await one("insert into budgets (name, owner_user_id) values ('Drop', $1) returning id", [user]);
    const account = await one("insert into accounts (budget_id, name, type, account_group) values ($1, 'A', 'checking', 'CASH') returning id", [budget]);
    const row = await one(
      "insert into transactions (budget_id, account_id, date, amount, import_id, created_at) values ($1, $2, '2026-01-02', -1, 'pluggy:1', '2026-01-02') returning id",
      [budget, account],
    );
    await db.query("insert into connection_transactions (transaction_id, budget_id, provider, external_transaction_id) values ($1, $2, 'pluggy', '1')", [row, budget]);
    await db.query("insert into one_time_jobs (name, result) values ($1, '{}')", [RECORD]);
    await fn({
      db,
      budget,
      row,
      put: (doc, json) =>
        doc === 'metadata'
          ? db.query('update transactions set metadata = $2 where id = $1', [row, json === null ? null : JSON.stringify(json)])
          : db.query(`update connection_transactions set ${doc} = $2 where transaction_id = $1`, [row, JSON.stringify(json ?? {})]),
      refusal: () => runMigrations(db).then(() => null, (err: Error) => err.message),
    });
  });
}

/** `a.b` = value, as an object. */
const nested = (path: string, value: unknown): unknown => path.split('.').reduceRight<unknown>((inner, key) => ({ [key]: inner }), value);

/** Where a party's value is kept as it was sent; `PLUGGY_KEY_COLUMNS` names the normalized one. */
const AS_SENT: Record<string, string> = { document: 'sent_document', bank_code: 'sent_bank_code', ispb: 'sent_ispb', branch: 'sent_branch', account_number: 'sent_account_number' };
const RAW = [...PLUGGY_KEY_COLUMNS].map(([path, home]): [Doc, string, string] => {
  const [table, column] = home.split('.') as [string, string];
  const side = /^paymentData\.(payer|receiver)\./.exec(path)?.[1];
  return ['raw_payload', path, side ? `${side}.${AS_SENT[column] ?? column}` : `${table}.${column}`];
});
const SYNCED = Object.entries({ date: 'synced_date', amount: 'synced_amount', memo: 'synced_memo', payee: 'synced_payee_name' }).map(
  ([path, column]): [Doc, string, string] => ['last_synced_payload', path, `connection_transactions.${column}`],
);
const FILE = Object.entries({
  source: 'source',
  line: 'line_number',
  description: 'description',
  id: 'external_id',
  card: 'card',
  type: 'entry_type',
  'counterparty.name': 'counterparty_name',
  'counterparty.document': 'counterparty_document',
  'counterparty.agency': 'counterparty_agency',
  'counterparty.account': 'counterparty_account',
}).map(([path, column]): [Doc, string, string] => ['metadata', path, `statement_rows.${column}`]);
const HOMES = [...RAW, ...SYNCED, ...FILE];
/** The bank's id is never empty (NOT NULL). */
const CAN_BE_EMPTY = HOMES.filter(([, , home]) => home !== 'connection_transactions.external_transaction_id');

const FILE_ROW = {
  source: 'contabilizei',
  line: 7,
  description: 'Pix enviado',
  id: 'n1',
  card: '4321',
  type: 'PIX',
  counterparty: { name: 'Bia', document: '168.995.350-09', agency: '0001', account: '1234-6' },
  columns: { Data: '12/03', Texto: 'say "hi"; bye', Valor: '10,50', Vazio: '' },
};
const FILE_LINE = '12/03;"say ""hi""; bye";10,50;';

/** Every column of the row filled by the sync's own writer, and the JSON it was filled from. */
async function fill({ db, budget, row, put }: Before): Promise<void> {
  const raw = fullPluggyObject();
  const synced = { date: '2026-01-02', amount: -45600, memo: 'Memo', payee: 'Loja' };
  await db.query('delete from connection_transactions where transaction_id = $1', [row]);
  await insertBankRow(db, row, { externalId: 'full', raw, synced });
  await db.query(
    `insert into statement_rows (transaction_id, budget_id, source, line_number, original_line, description, external_id, card, entry_type,
                                 counterparty_name, counterparty_document, counterparty_agency, counterparty_account)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
    [row, budget, FILE_ROW.source, FILE_ROW.line, FILE_LINE, FILE_ROW.description, FILE_ROW.id, FILE_ROW.card, FILE_ROW.type, ...Object.values(FILE_ROW.counterparty)],
  );
  await put('raw_payload', raw);
  await put('last_synced_payload', synced);
  await put('metadata', FILE_ROW);
}

describe.skipIf(!dbReady)('0033 drops the bank JSON', () => {
  it('knows the same homes as the app', () => {
    const leaves = (node: object, path = ''): string[] =>
      Object.entries(node).flatMap(([key, value]) => (typeof value === 'string' ? [`${path}${key} ${value}`] : leaves(value, `${path}${key}.`)));
    const homes = JSON.parse(/homes constant jsonb := '([^']+)'/.exec(migrationSql(DROP))![1]!) as Record<Doc, object>;
    const inFile = Object.entries(homes).flatMap(([doc, node]) => leaves(node).map((home) => `${doc} ${home}`));
    expect(inFile.sort()).toEqual(HOMES.map((home) => `${home[0]} ${home[1]} ${home[2]}`).sort());
    expect(RAW.length).toBeGreaterThan(65);
  });

  it('not while any single key is only in the JSON, with no row in the tables that keep it', async () => {
    await before(async ({ row, put, refusal }) => {
      for (const [doc, path, home] of CAN_BE_EMPTY) {
        await put(doc, nested(path, path === 'line' ? 1 : 'x'));
        expect(await refusal()).toBe(
          `migration ${DROP} failed: dropping the bank JSON would lose values: 1 rows with ${doc}.${path} but no ${home} (${row}). Nothing changed; the release before runs on this database as it is`,
        );
        await put(doc, null);
      }
    });
  }, 120_000);

  it('nor while a single column of a filled row is empty; with all of them filled it drops, and the rows stay', async () => {
    await before(async (at) => {
      const { db, row, refusal } = at;
      await fill(at);
      for (const [doc, path, home] of CAN_BE_EMPTY) {
        // The object says one of the two spellings.
        if (/instalment/i.test(path)) continue;
        const [name, column] = home.split('.') as [string, string];
        const side = name === 'payer' || name === 'receiver';
        const where = `where transaction_id = '${row}'${side ? ` and role = '${name}'` : ''}`;
        const table = side ? 'pluggy_transaction_parties' : name;
        // The normalized number and its type are only there together.
        const columns = column === 'document_type' ? ['document', 'document_type'] : [column];
        const kept = (await db.query(`select ${columns.join(', ')} from ${table} ${where}`)).rows[0];
        expect([home, kept[column] ?? null]).not.toEqual([home, null]);
        await db.query(`update ${table} set ${columns.map((c) => `${c} = null`).join(', ')} ${where}`);
        expect(await refusal()).toContain(`1 rows with ${doc}.${path} but no ${home} (${row})`);
        await db.query(`update ${table} set ${columns.map((c, i) => `${c} = $${i + 1}`).join(', ')} ${where}`, columns.map((c) => kept[c]));
      }
      expect(await jsonColumns(db)).toBe(3);
      expect(await refusal()).toBeNull();
      expect(await jsonColumns(db)).toBe(0);
      expect((await db.query('select t.id, cs.bank_text from transactions t join connection_transactions cs on cs.transaction_id = t.id')).rows).toEqual([{ id: row, bank_text: 'MERCADO LIVRE 02/06' }]);
      expect((await db.query("select to_regclass('public.rename_rule_shadow') as shadow, to_regclass('public.rename_rule_conversions') as undo")).rows).toEqual([
        { shadow: null, undo: 'rename_rule_conversions' },
      ]);
    });
  }, 120_000);

  it('nor for what no column is for, without repeating a value or a key that may be one', async () => {
    await before(async (at) => {
      const { db, row, put, refusal } = at;
      await fill(at);
      for (const [doc, json, said] of [
        ['raw_payload', { ...fullPluggyObject(), novelty: { of: true } }, 'raw_payload.novelty.of but no column for it'],
        ['raw_payload', { ...fullPluggyObject(), acquirerData: [{ note: null }, { note: 'secret' }] }, 'raw_payload.acquirerData[] but no column for it'],
        ['raw_payload', { ...fullPluggyObject(), status: ['secret'] }, 'raw_payload.status[] but no pluggy_transactions.status'],
        ['raw_payload', { a: { b: { c: { d: { e: 1 } } } } }, 'raw_payload.a.b.c.d.<more> but no column for it'],
        ['raw_payload', { merchant: 'secret' }, 'raw_payload.merchant but no column for it'],
        // A key that looks like the path of a known one.
        ['raw_payload', { ...fullPluggyObject(), 'merchant.name': 'secret' }, 'raw_payload.<key not shown> but no column for it'],
        ['raw_payload', { ...fullPluggyObject(), '168.995.350-09': 'secret' }, 'raw_payload.<key not shown> but no column for it'],
        ['raw_payload', 'secret', 'raw_payload but no column for it'],
        ['raw_payload', [fullPluggyObject()], 'raw_payload[] but no column for it'],
        ['last_synced_payload', { cleared: false }, 'last_synced_payload.cleared but no column for it'],
        ['metadata', { ...FILE_ROW, note: 'secret' }, 'metadata.note but no column for it'],
        ['metadata', { columns: ['secret'] }, 'metadata.columns[] but no column for it'],
        ['metadata', { columns: { Valor: { deep: 'secret' } } }, 'metadata.columns.Valor.deep but no column for it'],
        ['metadata', { columns: { Texto: 'bye"' } }, 'metadata.columns but no such cell in statement_rows.original_line'],
        ['metadata', { columns: { Valor: '0,50' } }, 'metadata.columns but no such cell in statement_rows.original_line'],
      ] as const) {
        const column = doc === 'metadata' ? 'select metadata as json from transactions where id = $1' : `select ${doc} as json from connection_transactions where transaction_id = $1`;
        const kept = (await db.query<{ json: unknown }>(column, [row])).rows[0]!.json;
        await put(doc, json);
        const message = await refusal();
        expect(message).toContain(`1 rows with ${said} (${row})`);
        expect(message).not.toMatch(/secret|168/);
        await put(doc, kept);
      }
      await db.query("update connection_transactions set provider = 'other' where transaction_id = $1", [row]);
      expect(await refusal()).toContain(`1 rows with (provider is not pluggy) raw_payload.accountId but no column for it (${row})`);
    });
  }, 60_000);

  it('a cell stored as "header: cell" is there too', async () => {
    await before(async ({ db, budget, row, put, refusal }) => {
      await db.query("insert into statement_rows (transaction_id, budget_id, source, original_line) values ($1, $2, 'x', $3)", [row, budget, 'Data: 12/03\nValor: 10,50']);
      await put('metadata', { source: 'x', columns: { Data: '12/03', Valor: '10,50' } });
      expect(await refusal()).toBeNull();
    });
  });

  it('empty leftovers hold nothing', async () => {
    for (const [raw, synced, file] of [
      [{ a: null, b: [], c: {}, d: [{ e: ' \u00a0\n' }] }, { date: '', amount: null }, []],
      [[], { memo: null }, { a: null, columns: { x: '' } }],
      ['', {}, ''],
    ] as const) {
      await before(async ({ db, put, refusal }) => {
        await db.query("update connection_transactions set provider = 'other'");
        await put('raw_payload', raw);
        await put('last_synced_payload', synced);
        await put('metadata', file);
        expect(await refusal()).toBeNull();
        expect(await jsonColumns(db)).toBe(0);
      });
    }
  }, 60_000);

  it('not without the backfill on record, for the database or the budget', async () => {
    await before(async (at) => {
      const { db, budget, refusal } = at;
      await fill(at);
      await db.query('delete from one_time_jobs');
      expect(await refusal()).toContain(`${DROP} failed: the bank JSON may still be the only copy of what the bank sent for budgets ${budget}. Run the worker`);
      await db.query("insert into one_time_jobs (name, result) values ($1, '{}')", [`${RECORD}:${budget}`]);
      expect(await refusal()).toBeNull();
    });
  });

  it('not while a version that writes the JSON is connected; it says everything it found at once', async () => {
    await before(async ({ db, row, put, refusal }) => {
      // The pool of such a version gives its sessions no name.
      const old = new pg.Client({ connectionString: db.options.connectionString });
      await old.connect();
      try {
        await put('raw_payload', { status: 'POSTED' });
        expect(await refusal()).toContain(
          `${DROP} failed: 1 sessions of an api or worker that is too old are still connected: roll out the release before this one completely first. dropping the bank JSON would lose values: 1 rows with raw_payload.status but no pluggy_transactions.status (${row})`,
        );
        await put('raw_payload', null);
        // Without any JSON there was never such a version here.
        expect(await refusal()).toBeNull();
      } finally {
        await old.end();
      }
    });
  });

  it('writes no large temporary file, however many rows there are', async () => {
    await before(async (at) => {
      const { db, row, refusal } = at;
      await fill(at);
      await db.query('create table copies as select gen_short_id() as id from generate_series(1, 1500)');
      for (const [table, own] of [
        ['transactions', "'id', c.id, 'import_id', c.id"],
        ['connection_transactions', "'transaction_id', c.id, 'external_transaction_id', c.id"],
        ...['pluggy_transactions', 'pluggy_card_transactions', 'pluggy_transaction_parties', 'statement_rows'].map((name) => [name, "'transaction_id', c.id"]),
      ]) {
        const key = table === 'transactions' ? 'id' : 'transaction_id';
        await db.query(`insert into ${table} select (jsonb_populate_record(o, jsonb_build_object(${own}))).* from ${table} o cross join copies c where o.${key} = $1`, [row]);
      }
      // The migration limits them to 100 MB itself, for a role that may, like this one.
      expect((await db.query("select has_parameter_privilege('temp_file_limit', 'set') as may")).rows).toEqual([{ may: true }]);
      expect(await refusal()).toBeNull();
    });
  }, 60_000);

  it('gives way to a write that already holds one of its tables, and holds up nobody', async () => {
    await before(async ({ db, budget, row }) => {
      const write = await db.connect();
      try {
        await write.query('begin');
        await write.query('update connection_transactions set blocked = true where transaction_id = $1', [row]);
        const migrating = runMigrations(db);
        let done = false;
        void migrating.then(() => { done = true; });
        for (let i = 0; i < 20; i++) {
          await Bun.sleep(25);
          // Somebody else, with the patience of a person's write (person-write.ts).
          await db.query("begin; set local lock_timeout = '300ms'; update transactions set memo = 'other' where false; update budgets set name = name where false; commit");
        }
        expect(done).toBe(false);
        // The drop takes transactions first. Keeping it while it waits for the table held here would be a deadlock.
        await write.query('update transactions set memo = $2 where id = $1', [row, 'mine']);
        await write.query('update budgets set revision = revision + 1 where id = $1', [budget]);
        await write.query('commit');
        await migrating;
      } finally {
        write.release();
      }
      expect(await jsonColumns(db)).toBe(0);
      expect((await db.query('select t.memo, cs.blocked from transactions t join connection_transactions cs on cs.transaction_id = t.id')).rows).toEqual([{ memo: 'mine', blocked: true }]);
    });
  }, 30_000);

  it('gives up on a write that stays open, and drops at the next start', async () => {
    await before(async (at) => {
      const { db, row, refusal } = at;
      await fill(at);
      const write = await db.connect();
      try {
        await write.query('begin');
        await write.query('update connection_transactions set blocked = true where transaction_id = $1', [row]);
        expect(await refusal()).toBe(`migration ${DROP} failed: a sync or another write held the tables for 30 seconds. Nothing changed; the next start tries again`);
        expect(await jsonColumns(db)).toBe(3);
        // The connection it used is free of what it set, and so are the tables.
        await db.query("begin; set local lock_timeout = '300ms'; update transactions set memo = 'other' where false; commit");
        await write.query('commit');
      } finally {
        write.release();
      }
      expect(await refusal()).toBeNull();
      expect(await jsonColumns(db)).toBe(0);
    });
  }, 60_000);
});
