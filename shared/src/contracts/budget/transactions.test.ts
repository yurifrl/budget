import { describe, expect, test } from 'bun:test';

import { inputLocations } from '../../operation-contract';
import { STATEMENT_BATCH_LIMIT, transactionsBulk, transactionsBulkPreview, transactionsCreate, transactionsDelete, transactionsGet, transactionsUpdate } from './transactions';

const budget_id = '11141111111';
const account_id = '22242222222';
const id = '33343333333';
const deltas = [{ account_id, cleared_delta: 7, uncleared_delta: 0 }];
const txn = {
  account_id,
  date: '2025-04-02',
  payee: '',
  category_id: null,
  memo: '',
  outflow: 1000,
  inflow: 0,
  cleared: 'uncleared',
  approved: true,
  flag: null,
  repeat: '',
};

// G13: clients can no longer supply balance deltas. The input objects are
// non-strict, so a stray `deltas` key is stripped from the parsed input.
describe('transactions contracts carry no client balance deltas', () => {
  test('create strips a supplied deltas key', () => {
    const parsed = transactionsCreate.input.parse({ budget_id, txn, deltas });
    expect(parsed).not.toHaveProperty('deltas');
  });

  test('update strips a supplied deltas key', () => {
    const parsed = transactionsUpdate.input.parse({ id, budget_id, patch: { memo: 'x' }, deltas });
    expect(parsed).not.toHaveProperty('deltas');
  });

  test('delete strips a supplied deltas key', () => {
    const parsed = transactionsDelete.input.parse({ id, budget_id, deltas });
    expect(parsed).not.toHaveProperty('deltas');
  });

  test('the input shapes do not declare deltas', () => {
    for (const c of [transactionsCreate, transactionsUpdate, transactionsDelete]) {
      expect(Object.keys(c.input.shape)).not.toContain('deltas');
    }
  });
});

test('statement preview accepts the exact import body and returns decisions in input order', () => {
  const input = { budget_id, account_id, txns: [txn, { ...txn, import_id: 'bank:1' }] };
  expect(transactionsBulkPreview.input.parse(input)).toEqual(transactionsBulk.input.parse(input));
  expect(inputLocations(transactionsBulkPreview)).toEqual({ path: [], query: [], body: ['budget_id', 'account_id', 'txns'] });
  expect(transactionsBulkPreview.input.safeParse({ ...input, txns: [] }).success).toBe(false);
  expect(transactionsBulkPreview.input.safeParse({ ...input, txns: Array(STATEMENT_BATCH_LIMIT + 1).fill(txn) }).success).toBe(false);
  expect(transactionsBulkPreview.input.safeParse({ ...input, txns: [{ ...txn, inflow: 10 }] }).success).toBe(false);
  const rows = (['existing', 'new', 'repeated'] as const).map((status) => ({ status, payee: 'Coffee' }));
  expect(transactionsBulkPreview.output!.parse({ rows })).toEqual({ rows });
  expect(transactionsBulkPreview.output!.safeParse({ rows: [{ status: 'unknown', payee: '' }] }).success).toBe(false);
});

describe('transactionsGet contract', () => {
  const row = {
    id,
    account_id,
    date: '2025-04-02',
    amount: -12340,
    payee_id: null,
    payee_name: 'Coffee',
    category_id: null,
    category_name: null,
    account_name: 'Card',
    memo: null,
    cleared: 'cleared',
    approved: true,
    flag_color: null,
    flag_name: null,
    transfer_account_id: null,
    transfer_transaction_id: null,
    reconciliation_transfer: false,
    matched_transaction_id: null,
    import_id: 'pluggy:tx-1',
    import_payee_name: null,
    import_payee_name_original: null,
    debt_transaction_type: null,
    repeat: 'never',
    repeat_rule_id: null,
    occurrence_date: null,
    subtransactions: [],
    upcoming: false,
    deleted: false,
  };

  test('GET /transactions/:id with budget_id in the query', () => {
    expect(transactionsGet.method).toBe('GET');
    expect(transactionsGet.path).toBe('/transactions/:id');
    expect(inputLocations(transactionsGet)).toEqual({ path: ['id'], query: ['budget_id'], body: [] });
    expect(transactionsGet.kind).toBe('read');
  });

  test('a hand-entered row answers import: null', () => {
    expect(transactionsGet.output!.safeParse({ transaction: row, import: null }).success).toBe(true);
  });

  test('a bank-imported row carries what the bank sent as stored fields', () => {
    const imported = {
      provider: 'pluggy',
      bank_transaction_id: 'tx-1',
      connection_id: null,
      bank_name: 'Nubank',
      state: 'edited',
      last_synced_payload: { date: '2026-11-23', amount: -12340, memo: '', payee: 'Cafe' },
      raw: null,
      raw_received_at: '2026-11-23T10:00:00.000Z',
      updated_at: '2026-11-23T10:00:00.000Z',
    };
    const bank_record = { text: 'CAFE', bank: { description_raw: 'CAFE', amount_in_account_currency: -12340 }, card: { installment_number: 1, total_installments: 3 }, payer: null, receiver: null, file: null, other_party: null };
    expect(transactionsGet.output!.safeParse({ transaction: row, bank_record, import: imported }).success).toBe(true);
    expect(transactionsGet.output!.safeParse({ transaction: row, bank_record: { ...bank_record, bank: { balance: '1.50' } }, import: imported }).success).toBe(false);
    expect(transactionsGet.output!.safeParse({ transaction: row, import: { ...imported, state: 'blocked' } }).success).toBe(false);
    expect(transactionsGet.output!.safeParse({ transaction: row, bank_record, import: { ...imported, raw: null } }).success).toBe(true);
  });

  test('the transaction requires its account name and split legs', () => {
    const noAccount: Record<string, unknown> = { ...row };
    delete noAccount.account_name;
    expect(transactionsGet.output!.safeParse({ transaction: noAccount, import: null }).success).toBe(false);
  });
});
