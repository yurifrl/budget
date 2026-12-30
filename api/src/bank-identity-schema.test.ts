/**
 * The tables of migrations 0014 and 0015 take exactly what the shared normalizers produce
 * (`@shared/domain/bank-identity`), and refuse anything else.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';

import {
  normalizeAccountNumber,
  normalizeBankCode,
  normalizeBranch,
  normalizeDocument,
  normalizeIspb,
} from '@shared/domain/bank-identity';
import { cleanupFixtures, newBudget, newTransaction, type BudgetFixture } from './categorize/testing';
import { pool } from './core/db';

let reachable = true;
try {
  await pool.query('select 1');
} catch {
  reachable = false;
}

describe.skipIf(!reachable)('bank identity tables', () => {
  let b: BudgetFixture;
  let txn: string;

  beforeAll(async () => {
    b = await newBudget('bank-identity');
    txn = await newTransaction({ budgetId: b.budgetId, accountId: b.accountId, date: '2026-12-01', amount: -1000, rawPayload: { id: 'x' }, bankColumns: false });
  });
  afterAll(cleanupFixtures);

  /** Replace the row of `key` in `table`, so each case starts clean. */
  async function put(table: string, key: string, id: string, values: Record<string, unknown>): Promise<void> {
    await pool.query(`delete from ${table} where ${key} = $1`, [id]);
    const row = { [key]: id, budget_id: b.budgetId, ...values };
    const cols = Object.keys(row);
    await pool.query(`insert into ${table} (${cols.join(', ')}) values (${cols.map((_, i) => `$${i + 1}`).join(', ')})`, Object.values(row));
  }
  const party = (values: Record<string, unknown>) => put('transaction_other_parties', 'transaction_id', txn, { direction: 'receiver', ...values });
  const account = (values: Record<string, unknown>) => put('account_identities', 'account_id', b.accountId, values);

  it('takes every normalized form', async () => {
    for (const raw of ['123.456.788-44', '***.***.**8-44', '123.***.***-44', '**.***.***/***1-27', '12.ABC.345/01DE-35']) {
      const doc = normalizeDocument(raw)!;
      await party({ document: doc.document, document_type: doc.documentType });
      await account({ document: doc.document, document_type: doc.documentType, document_source: 'bank' });
    }
    for (const raw of ['*****1-7', '*****417', '00109466', '10946-6', '12345-X', '12345-P']) await party({ account_number: normalizeAccountNumber(raw) });
    for (const raw of ['1', '**95', '1234-5']) await party({ branch: normalizeBranch(raw) });
    await party({ bank_code: normalizeBankCode('1'), ispb: normalizeIspb('0') });
    expect((await pool.query('select bank_code, ispb from transaction_other_parties where transaction_id = $1', [txn])).rows).toEqual([
      { bank_code: '001', ispb: '00000000' },
    ]);
  });

  it('refuses a value that did not go through the normalizers', async () => {
    for (const bad of [
      { document: '123.456.788-44', document_type: 'cpf' },
      { document: '12345678844' },
      { document_type: 'cpf' },
      { document: '12345678844', document_type: 'cnpj' },
      { document: '***********', document_type: 'cpf' },
      { bank_code: '1' },
      { ispb: '***01190' },
      { branch: '1' },
      { branch: '****' },
      { account_number: '0010946-6x' },
      { account_number: '-6' },
      { account_number: '****' },
      { direction: 'both' },
    ]) {
      await expect(party(bad)).rejects.toThrow(/check constraint/);
    }
  });

  it('an account value names its source; only the user can leave a field empty on purpose', async () => {
    await account({ branch: '0001', branch_source: 'user', bank_code: '341', ispb: '60701190', bank_source: 'bank' });
    await account({ branch: null, branch_source: 'user' });
    for (const bad of [
      { branch: '0001' },
      { branch: '0001', branch_source: 'file' },
      { branch: null, branch_source: 'bank' },
      { holder_name: 'Maria' },
      { bank_code: '341' },
      { ispb: '60701190' },
      { document: '12345678844', document_type: 'cpf' },
    ]) {
      await expect(account(bad)).rejects.toThrow(/source_check/);
    }
  });

  it('source rows hang off the transaction and go with it', async () => {
    await party({ name: 'Maria' });
    await put('pluggy_transactions', 'transaction_id', txn, { bank_time: '2026-12-01T03:00:00.000Z', type: 'DEBIT', balance: 1230, own_document: '********844', own_document_type: 'cpf', own_account_number: '10946-6' });
    await put('pluggy_card_transactions', 'transaction_id', txn, { card_number: '****1234', bill_forecast_date: '2027-01', payee_mcc: 742 });
    await put('statement_rows', 'transaction_id', txn, { source: 'csv', line_number: 2, original_line: 'a;b;c' });
    await pool.query('delete from transactions where id = $1', [txn]);
    for (const table of ['transaction_other_parties', 'pluggy_transactions', 'pluggy_card_transactions', 'statement_rows']) {
      expect((await pool.query(`select 1 from ${table} where transaction_id = $1`, [txn])).rowCount).toBe(0);
    }
  });
});
