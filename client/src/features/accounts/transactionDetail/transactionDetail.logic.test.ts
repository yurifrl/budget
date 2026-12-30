import { describe, expect, test } from 'bun:test';

import { moneyFormat } from '@/domain/format';
import type { TransactionDetails } from '@/budget/data/api';

import { detailFields, syncedFields } from './transactionDetail.logic';

const fmt = moneyFormat();

const txn = (over: Partial<TransactionDetails['transaction']> = {}): TransactionDetails['transaction'] => ({
  id: 'txn-1',
  account_id: 'acc-1',
  date: '2026-11-20',
  amount: -12340,
  payee_id: 'p-1',
  payee_name: 'Padaria',
  category_id: 'c-1',
  category_name: 'Groceries',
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
  import_id: null,
  import_payee_name: null,
  import_payee_name_original: null,
  debt_transaction_type: null,
  repeat: 'never',
  repeat_rule_id: null,
  occurrence_date: null,
  subtransactions: [],
  upcoming: false,
  deleted: false,
  ...over,
});
const names = { payee: 'Padaria', flag: null };

describe('detailFields', () => {
  test('a plain hand-entered row: the always-shown fields, formatted', () => {
    const rows = detailFields(txn(), fmt, names);
    expect(rows.map((r) => [r.key, r.value])).toEqual([
      ['date', fmt.formatDate('2026-11-20')],
      ['payee', 'Padaria'],
      ['category', 'Groceries'],
      ['account', 'Card'],
      ['amount', fmt.formatMoney(-1234)],
      ['cleared', 'Cleared'],
      ['approved', 'Yes'],
      ['id', 'txn-1'],
    ]);
    expect(rows.find((r) => r.key === 'id')?.mono).toBe(true);
  });

  test('optional fields appear only when set; a split shows Split', () => {
    const rows = detailFields(
      txn({
        memo: 'note',
        approved: false,
        cleared: 'uncleared',
        import_id: 'pluggy:tx-1',
        import_payee_name_original: 'PADARIA DO ZE',
        category_name: null,
        matched_transaction_id: 'txn-2',
        subtransactions: [
          {
            id: 's1', transaction_id: 'txn-1', amount: -1000, memo: null, payee_id: null, category_id: null,
            transfer_account_id: null, transfer_transaction_id: null, deleted: false, category_name: null,
          },
        ],
      }),
      fmt,
      { payee: 'Padaria', flag: 'Red' },
    );
    const byKey = Object.fromEntries(rows.map((r) => [r.key, r.value]));
    expect(byKey).toMatchObject({
      category: 'Split',
      memo: 'note',
      cleared: 'Uncleared',
      approved: 'No',
      flag: 'Red',
      matched: 'txn-2',
      importPayee: 'PADARIA DO ZE',
      importId: 'pluggy:tx-1',
    });
  });

  test('uncategorized and reconciled labels', () => {
    const byKey = Object.fromEntries(
      detailFields(txn({ category_name: null, category_id: null, cleared: 'reconciled' }), fmt, names).map((r) => [r.key, r.value]),
    );
    expect(byKey.category).toBe('Uncategorized');
    expect(byKey.cleared).toBe('Reconciled');
  });
});

describe('syncedFields', () => {
  test('what the last sync wrote, without what it did not', () => {
    const rows = syncedFields({ date: '2026-11-20', amount: -12340, memo: '', payee: 'PADARIA' }, fmt);
    expect(rows.map((r) => [r.key, r.value])).toEqual([
      ['date', fmt.formatDate('2026-11-20')],
      ['payee', 'PADARIA'],
      ['amount', fmt.formatMoney(-1234)],
    ]);
    expect(syncedFields({ date: null, amount: null, memo: null, payee: null }, fmt)).toEqual([]);
  });
});
