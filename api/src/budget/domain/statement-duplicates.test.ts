import { expect, test } from 'bun:test';

import { statementDecisions, type StatementTxn } from './statement-duplicates';

const coffee: StatementTxn = {
  date: '2026-10-25', payee: 'Coffee', category_id: null, memo: '', inflow: 0, outflow: 5000,
};
const stored = {
  import_id: 'YNAB:-5000:2026-10-25:shop:3', name: 'Coffee', original: ' CAFE 123 ',
};

test('bank ids take precedence over matching text and amount, and are consumed in file order', () => {
  const decide = statementDecisions([stored, { ...stored, import_id: 'bank_%' }]);
  expect(decide({ ...coffee, import_id: 'bank_%', payee: 'Renamed' }, 'other').status).toBe('existing');
  const next = { ...coffee, import_id: 'bank_2' };
  expect(decide(next, 'shop')).toEqual({ status: 'new', occurrence: null });
  expect(decide({ ...next, inflow: 1000, outflow: 0 }, 'other').status).toBe('repeated');
});

test('either text survives a payee rule change but only the same payee ignores case', () => {
  const decide = statementDecisions([stored]);
  expect(decide({ ...coffee, payee: 'New name', import_payee_name_original: 'CAFE 123' }, 'other').status).toBe('existing');
  expect(decide({ ...coffee, payee: ' Coffee ' }, 'other').status).toBe('existing');
  expect(decide({ ...coffee, payee: 'cafe 123' }, 'shop').status).toBe('existing');
  expect(decide({ ...coffee, payee: 'cafe 123' }, 'other').status).toBe('new');
});

test('separate charges without bank ids get the next occurrence even when one has no text', () => {
  const decide = statementDecisions([stored, { ...stored, import_id: 'YNAB:-5000:2026-10-25:shop:5', name: null, original: null }]);
  const next = { ...coffee, payee: 'Espresso' };
  expect(decide(next, 'shop')).toEqual({ status: 'new', occurrence: 6 });
  expect(decide(coffee, 'shop').status).toBe('existing');
  expect(decide(next, 'shop')).toEqual({ status: 'new', occurrence: 7 });
  expect(decide({ ...next, payee: '' }, '-')).toEqual({ status: 'new', occurrence: 1 });
});

test('changing the day, absolute amount or direction makes a separate transaction', () => {
  const decide = statementDecisions([stored]);
  expect(decide({ ...coffee, date: '2026-10-26' }, 'shop').status).toBe('new');
  expect(decide({ ...coffee, outflow: 5001 }, 'shop').status).toBe('new');
  expect(decide({ ...coffee, inflow: 5000, outflow: 0 }, 'shop').status).toBe('new');
});
