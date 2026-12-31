/**
 * What an import writes to `statement_rows` and `transaction_other_parties`
 * (budget-2xza), through the bulk operation. DB-gated; one budget per test,
 * deleted in afterAll.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Hono } from 'hono';

import { newId } from '@shared/id';

import { contracts } from '../../catalog';
import { pool } from '../../core/db';
import { dbReady } from '../../core/test-gate';
import { storedJson } from '../../connections/testing';
import { makeOpCaller } from '../../core/test-op';
import { httpOnError } from '../../core/validate';
import type { IdentityUser } from '../../user';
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

const preview = async (b: string, account: string, txns: unknown[]) => {
  const res = await op('budget_transactions_bulk_preview', { budget_id: b, account_id: account, txns });
  expect(res.status, JSON.stringify(res.json)).toBe(200);
  return res.json.rows;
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
  test('preview agrees with import for overlapping files, repeated bank ids and independent identical charges', async () => {
    const { b, account } = await newAccount();
    const other = newId();
    await pool.query(`INSERT INTO accounts (id, budget_id, name, type, account_group) VALUES ($1,$2,'Other','checking','CASH')`, [other, b]);
    const bank = txns[1]!;
    const charge = { ...base, date: '2026-03-13', outflow: 50_000, payee: 'Café' };
    const file = [txns[0], bank, charge, bank, charge];
    await bulk(b, account, [txns[0]]);
    const before = await written(b);
    const decisions = await preview(b, account, file);
    expect(decisions).toEqual([
      { status: 'existing', payee: 'Yuri freire lima' },
      { status: 'new', payee: 'Padaria' },
      { status: 'new', payee: 'Café' },
      { status: 'repeated', payee: 'Padaria' },
      { status: 'new', payee: 'Café' },
    ]);
    expect(await written(b)).toEqual(before);
    expect(await transactionCount(b)).toBe(1);
    expect(await bulk(b, account, file)).toEqual({ imported: 3, duplicates: 2 });
    expect(await preview(b, account, file)).toEqual(decisions.map(({ payee }: { payee: string }) => ({ payee, status: 'existing' })));
    expect(await preview(b, other, txns)).toEqual([
      { status: 'new', payee: 'Yuri freire lima' }, { status: 'new', payee: 'Padaria' },
    ]);
    // Exact bank ids are independent of edited descriptions. Changing the
    // association of a row without an id preserves its original statement text.
    expect(await preview(b, account, [{ ...bank, payee: 'Edited' }, { ...txns[0], payee: 'Other name' }])).toEqual([
      { status: 'existing', payee: 'Edited' }, { status: 'existing', payee: 'Other name' },
    ]);
  });

  test('preview creates neither ordinary nor transfer payees and does not bump the budget revision', async () => {
    const { b, account } = await newAccount();
    const file = [txns[1], { ...txns[0], payee: 'Transfer : Empresa' }];
    const snapshot = async () => (await pool.query(
      `SELECT revision, uncleared_balance, transfer_payee_id, (SELECT count(*) FROM payees WHERE budget_id = $1) AS payees
       FROM budgets b JOIN accounts a ON a.budget_id = b.id WHERE b.id = $1`, [b],
    )).rows;
    const before = await snapshot();
    expect(await preview(b, account, file)).toEqual([{ status: 'new', payee: 'Padaria' }, { status: 'new', payee: '' }]);
    expect(await snapshot()).toEqual(before);
    expect(await transactionCount(b)).toBe(0);
  });

  test('a deleted row no longer blocks an import and a closed account rejects the preview', async () => {
    const { b, account } = await newAccount();
    await bulk(b, account, txns);
    await pool.query('UPDATE transactions SET deleted = true WHERE budget_id = $1', [b]);
    expect(await preview(b, account, txns)).toEqual([
      { status: 'new', payee: 'Yuri freire lima' }, { status: 'new', payee: 'Padaria' },
    ]);
    await pool.query('UPDATE accounts SET closed = true WHERE budget_id = $1', [b]);
    const closed = await op('budget_transactions_bulk_preview', { budget_id: b, account_id: account, txns });
    expect(closed.status).toBe(409);
    expect(closed.json.code).toBe('account_closed');
  });

  test('writes the file row and the other party; the same file again changes nothing', async () => {
    const { b, account } = await newAccount();
    expect(await bulk(b, account, txns)).toEqual({ imported: 2, duplicates: 0 });
    const first = await written(b);
    expect(first.rows).toEqual(expectedRows);
    expect(first.parties).toEqual([expectedParty]);

    expect(await bulk(b, account, txns)).toEqual({ imported: 0, duplicates: 2 });
    expect(await transactionCount(b)).toBe(2);
    expect(await written(b)).toEqual(first);
    expect(await storedJson(b)).toEqual({ rows: 2, json: 0 });
  });

  test('the same provider id twice in one file is one row', async () => {
    const { b, account } = await newAccount();
    expect(await bulk(b, account, [txns[1], { ...txns[1], original_line: 'again' }])).toEqual({ imported: 1, duplicates: 1 });
    expect((await written(b)).rows).toEqual([expectedRows[1]]);
  });

  test('a file row the database refuses stops the whole import, so the file can be sent again; a refused other party costs only itself', async () => {
    const { b, account } = await newAccount();
    const refusing = async (table: string, check: string, run: () => Promise<void>) => {
      await pool.query(`ALTER TABLE ${table} ADD CONSTRAINT refused_by_test CHECK (${check}) NOT VALID`);
      try {
        await run();
      } finally {
        await pool.query(`ALTER TABLE ${table} DROP CONSTRAINT refused_by_test`);
      }
    };
    await refusing('statement_rows', "description IS DISTINCT FROM 'Padaria'", async () => {
      expect(await op('budget_transactions_bulk_import', { budget_id: b, account_id: account, txns })).toMatchObject({
        status: 500,
        json: { code: 'import_not_saved' },
      });
    });
    expect(await transactionCount(b)).toBe(0);

    await refusing('transaction_other_parties', "name IS DISTINCT FROM 'Yuri freire lima'", async () => {
      expect(await bulk(b, account, txns)).toEqual({ imported: 2, duplicates: 0 });
    });
    expect(await written(b)).toEqual({ rows: expectedRows, parties: [] });
    expect(await bulk(b, account, txns)).toEqual({ imported: 0, duplicates: 2 });
  });

  test('an app version that sends no line and no metadata still imports', async () => {
    const { b, account } = await newAccount();
    const { metadata: _m, original_line: _l, ...bare } = txns[0]!;
    expect(await bulk(b, account, [bare])).toEqual({ imported: 1, duplicates: 0 });
    expect(await written(b)).toEqual({ rows: [], parties: [expectedParty] });
  });
});
