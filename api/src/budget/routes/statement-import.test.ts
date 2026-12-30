/**
 * What an import writes to `statement_rows` and `transaction_other_parties`
 * (budget-2xza): through the bulk operation, then the same rows stored without
 * them and filled by the backfill. DB-gated; one budget per test, deleted in
 * afterAll.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Hono } from 'hono';

import { newId } from '@shared/id';

import { contracts } from '../../catalog';
import { pool } from '../../core/db';
import { dbReady } from '../../core/test-gate';
import { makeOpCaller } from '../../core/test-op';
import { httpOnError } from '../../core/validate';
import type { IdentityUser } from '../../user';
import { backfillStatementRows } from '../domain/statement-backfill';
import budget from '../index';

const user: IdentityUser = { id: newId(), email: 'statement-import@syscd.local', googleSub: null, role: 'user', status: 'active' };
const app = new Hono();
app.onError(httpOnError);
app.use('*', (c, next) => {
  c.set('user', user);
  return next();
});
app.route('/', budget);
const op = makeOpCaller(app, contracts);

const budgets: string[] = [];
async function newAccount(): Promise<{ b: string; account: string }> {
  const b = newId();
  await pool.query('INSERT INTO budgets (id, name, owner_user_id) VALUES ($1,$2,$3)', [b, 'statement-import', user.id]);
  await pool.query('INSERT INTO budget_members (budget_id, user_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [b, user.id]);
  budgets.push(b);
  const account = newId();
  await pool.query(`INSERT INTO accounts (id, budget_id, name, type, account_group) VALUES ($1,$2,'Empresa','checking','CASH')`, [account, b]);
  return { b, account };
}

const description = 'Pix enviado - Yuri freire lima\r\n***.***.**8-44\r\nAgência: 0001 / Conta: *****417';
const line = `12/03/2026,PIX,"${description}",-,"R$ 3.500,00",x`;
const columns = { Data: '12/03/2026', Lançamento: 'PIX', Descrição: description };
const base = { memo: 'PIX', inflow: 0, category_id: null };
/** A Contabilizei row (no provider id) and a Nubank one (provider id), as the client sends them. */
const txns = [
  {
    ...base,
    date: '2026-03-12',
    payee: 'Yuri freire lima',
    outflow: 3_500_000,
    import_payee_name_original: description,
    original_line: line,
    metadata: {
      source: 'contabilizei',
      line: 2,
      columns,
      description,
      type: 'PIX',
      counterparty: { name: 'Yuri freire lima', document: '***.***.**8-44', agency: '0001', account: '*****417' },
    },
  },
  {
    ...base,
    date: '2026-03-13',
    payee: 'Padaria',
    outflow: 50_000,
    import_id: 'nubank:abc:2026-03-13:-50000',
    original_line: '2026-03-13,-50.00,abc,Padaria',
    metadata: { source: 'nubank-conta', line: 3, columns: { Data: '2026-03-13' }, description: 'Padaria', id: 'abc' },
  },
];

const bulk = async (b: string, account: string, rows: unknown[]) => {
  const res = await op('budget_transactions_bulk_import', { budget_id: b, account_id: account, txns: rows });
  expect(res.status, JSON.stringify(res.json)).toBe(201);
  return res.json as { imported: number; duplicates: number };
};

/** Every column of both tables but the ids and times, plus the row version, so a rewrite shows. */
const written = async (b: string) => ({
  rows: (
    await pool.query(
      `SELECT s.source, s.line_number, s.original_line, s.description, s.external_id, s.card, s.entry_type, s.counterparty_name, s.counterparty_document,
              s.counterparty_agency, s.counterparty_account, s.xmin::text AS version
         FROM statement_rows s WHERE s.budget_id = $1 ORDER BY s.line_number`,
      [b],
    )
  ).rows,
  parties: (
    await pool.query(
      `SELECT direction, name, document, document_type, bank_code, ispb, branch, account_number, p.xmin::text AS version
         FROM transaction_other_parties p WHERE p.budget_id = $1 ORDER BY direction, name`,
      [b],
    )
  ).rows,
});
const transactionCount = async (b: string) => Number((await pool.query('SELECT count(*) FROM transactions WHERE budget_id = $1', [b])).rows[0].count);

const rowColumns = {
  card: null, entry_type: null, external_id: null, counterparty_name: null, counterparty_document: null, counterparty_agency: null, counterparty_account: null,
  version: expect.any(String),
};
const asParsed = { counterparty_name: 'Yuri freire lima', counterparty_document: '***.***.**8-44', counterparty_agency: '0001', counterparty_account: '*****417' };
const expectedRows = [
  { ...rowColumns, source: 'contabilizei', line_number: 2, original_line: line, description, entry_type: 'PIX', ...asParsed },
  { ...rowColumns, source: 'nubank-conta', line_number: 3, original_line: '2026-03-13,-50.00,abc,Padaria', description: 'Padaria', external_id: 'abc' },
];
const expectedParty = {
  direction: 'receiver',
  name: 'Yuri freire lima',
  document: '********844',
  document_type: 'cpf',
  bank_code: null,
  ispb: null,
  branch: '0001',
  account_number: '*****417',
  version: expect.any(String),
};

beforeAll(async () => {
  if (!dbReady) return;
  await pool.query(`INSERT INTO users (id, google_sub, email, role, status) VALUES ($1,$2,$3,'user','active')`, [user.id, user.id, user.email]);
});
afterAll(async () => {
  if (!dbReady) return;
  await pool.query('DELETE FROM budgets WHERE id = ANY($1::text[])', [budgets]);
  await pool.query('DELETE FROM users WHERE id = $1', [user.id]);
});

describe.skipIf(!dbReady)('statement import', () => {
  test('writes the file row and the other party; the same file again changes nothing', async () => {
    const { b, account } = await newAccount();
    expect(await bulk(b, account, txns)).toEqual({ imported: 2, duplicates: 0 });
    const first = await written(b);
    expect(first.rows).toEqual(expectedRows);
    expect(first.parties).toEqual([expectedParty]);

    expect(await bulk(b, account, txns)).toEqual({ imported: 0, duplicates: 2 });
    expect(await transactionCount(b)).toBe(2);
    expect(await written(b)).toEqual(first);
    // The backfill reads a party again as the import did: nothing to change.
    await backfillStatementRows(pool);
    expect(await written(b)).toEqual(first);
  });

  test('the same provider id twice in one file is one row', async () => {
    const { b, account } = await newAccount();
    expect(await bulk(b, account, [txns[1], { ...txns[1], original_line: 'again' }])).toEqual({ imported: 1, duplicates: 1 });
    expect((await written(b)).rows).toEqual([expectedRows[1]]);
  });

  test('a typed write the database refuses costs that copy, not the import', async () => {
    const { b, account } = await newAccount();
    await pool.query(`ALTER TABLE statement_rows ADD CONSTRAINT refused_by_test CHECK (description IS DISTINCT FROM 'Padaria') NOT VALID`);
    try {
      expect(await bulk(b, account, txns)).toEqual({ imported: 2, duplicates: 0 });
    } finally {
      await pool.query('ALTER TABLE statement_rows DROP CONSTRAINT refused_by_test');
    }
    expect(await transactionCount(b)).toBe(2);
    const after = await written(b);
    expect(after.rows).toEqual([expectedRows[0]]);
    expect(after.parties).toEqual([expectedParty]);
  });

  test('an app version that sends no line and no metadata still imports', async () => {
    const { b, account } = await newAccount();
    const { metadata: _m, original_line: _l, ...bare } = txns[0]!;
    expect(await bulk(b, account, [bare])).toEqual({ imported: 1, duplicates: 0 });
    expect(await written(b)).toEqual({ rows: [], parties: [expectedParty] });
  });
});

describe.skipIf(!dbReady)('statement backfill', () => {
  /** Rows as stored before the two tables were written: the JSON and the statement text only. */
  async function stored() {
    const { b, account } = await newAccount();
    await bulk(b, account, txns.map(({ original_line: _l, ...t }) => t));
    const { metadata: _m, original_line: _l, ...textOnly } = txns[0]!;
    await bulk(b, account, [{ ...textOnly, date: '2026-02-01', import_payee_name_original: 'Pix recebido YURI FREIRE LIMA LTDA', outflow: 0, inflow: 10 }]);
    await pool.query('DELETE FROM statement_rows WHERE budget_id = $1', [b]);
    await pool.query('DELETE FROM transaction_other_parties WHERE budget_id = $1', [b]);
    return { b, account };
  }

  test('a row from before the words of the file were kept gains them, and nothing else of it changes', async () => {
    const { b, account } = await newAccount();
    await bulk(b, account, txns);
    const first = await written(b);
    await pool.query('UPDATE statement_rows SET counterparty_name = NULL, counterparty_document = NULL, counterparty_agency = NULL, counterparty_account = NULL WHERE budget_id = $1', [b]);
    expect((await backfillStatementRows(pool)).failed).toBe(0);
    const plain = (rows: { version: string }[]) => rows.map(({ version: _version, ...row }) => row);
    const after = await written(b);
    // The line as sent, which the stored JSON does not have, is still there.
    expect(plain(after.rows)).toEqual(plain(first.rows));
    expect(after.parties).toEqual(first.parties);
    expect(await backfillStatementRows(pool)).toEqual({ rows: 0, parties: 0, removed: 0, failed: 0 });
    expect(await written(b)).toEqual(after);
  });

  test('fills both tables from the JSON and the text; running it again changes nothing', async () => {
    const { b } = await stored();
    const result = await backfillStatementRows(pool);
    expect(result.failed).toBe(0);
    expect(result.rows).toBeGreaterThanOrEqual(2);
    const first = await written(b);
    expect(first.rows.map((r) => [r.source, r.line_number, r.external_id, r.original_line])).toEqual([
      ['contabilizei', 2, null, expect.stringContaining('Lançamento: PIX')],
      ['nubank-conta', 3, 'abc', 'Data: 2026-03-13'],
    ]);
    expect(first.parties).toEqual([
      { ...expectedParty, direction: 'payer', name: 'YURI FREIRE LIMA LTDA', document: null, document_type: null, branch: null, account_number: null },
      expectedParty,
    ]);

    expect(await backfillStatementRows(pool)).toEqual({ rows: 0, parties: 0, removed: 0, failed: 0 });
    expect(await written(b)).toEqual(first);
  });

  const revision = async (b: string) => Number((await pool.query('SELECT revision FROM budgets WHERE id = $1', [b])).rows[0].revision);

  test('one batch is one commit: clients see the budget change once', async () => {
    const { b } = await stored();
    const before = await revision(b);
    await backfillStatementRows(pool);
    expect((await written(b)).parties).toHaveLength(2);
    expect(await revision(b)).toBe(before + 1);
  });

  test('a party an earlier reading stored is read again: corrected, removed, or left', async () => {
    // Settle what other suites left behind, so the counts below are this test's own.
    await backfillStatementRows(pool);
    const { b, account } = await newAccount();
    const row = (date: string, description: string) => ({
      ...base,
      date,
      payee: description.split('\n')[0]!,
      outflow: 1000,
      import_payee_name_original: description,
      metadata: { source: 'contabilizei', line: 2, columns: {}, description },
    });
    await bulk(b, account, [
      row('2026-01-01', 'Recarga celular\n11987654321'),
      row('2026-01-02', 'Pix enviado - A\n***.***.**…-44\nAgência: 0001 / Conta: *****417'),
      row('2026-01-03', 'TED - B\nAgência: 0001 / Conta: 22-3'),
    ]);
    const ids = (await pool.query<{ id: string }>('SELECT id FROM transactions WHERE budget_id = $1 ORDER BY date', [b])).rows.map((r) => r.id);
    // What the first version stored: a phone number as a CPF, and the cut document dropped.
    await pool.query('DELETE FROM transaction_other_parties WHERE budget_id = $1 AND transaction_id <> $2', [b, ids[2]]);
    await pool.query(
      `INSERT INTO transaction_other_parties (transaction_id, budget_id, direction, document, document_type) VALUES ($1, $2, 'receiver', '11987654321', 'cpf')`,
      [ids[0], b],
    );
    await pool.query(
      `INSERT INTO transaction_other_parties (transaction_id, budget_id, direction, name, branch, account_number) VALUES ($1, $2, 'receiver', 'A', '0001', '*****417')`,
      [ids[1], b],
    );
    // The amount was edited since the import: a description that does not say the side keeps the stored one.
    await pool.query('UPDATE transactions SET amount = 1000 WHERE id = $1', [ids[2]]);

    expect(await backfillStatementRows(pool)).toMatchObject({ parties: 1, removed: 1, failed: 0 });
    const first = await written(b);
    expect(first.parties.map((p) => [p.name, p.direction, p.document])).toEqual([
      ['A', 'receiver', '*********44'],
      ['B', 'receiver', null],
    ]);

    expect(await backfillStatementRows(pool)).toEqual({ rows: 0, parties: 0, removed: 0, failed: 0 });
    expect(await written(b)).toEqual(first);
  });

  test('a bank-synced row gets no party from the file', async () => {
    const { b } = await stored();
    const connection = newId();
    await pool.query(
      `INSERT INTO connection_transactions (transaction_id, budget_id, provider, external_transaction_id)
       SELECT id, budget_id, 'pluggy', $2 || id FROM transactions WHERE budget_id = $1`,
      [b, connection],
    );
    await backfillStatementRows(pool);
    const after = await written(b);
    expect(after.parties).toEqual([]);
    expect(after.rows).toHaveLength(2);

    // Nor is what the bank stored read again from the file's text.
    await pool.query(
      `INSERT INTO transaction_other_parties (transaction_id, budget_id, direction, name)
       SELECT id, budget_id, 'receiver', 'from the bank' FROM transactions WHERE budget_id = $1`,
      [b],
    );
    const bank = await written(b);
    await backfillStatementRows(pool);
    expect(await written(b)).toEqual(bank);
  });
});
