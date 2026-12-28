import { describe, expect, test } from 'bun:test';

import { moneyFormat } from '@/domain/format';
import { DEFAULT_FMT_PREFS } from '@/domain/fmtPrefs';
import type { DraftImportRow } from '../parsers';
import { accountChoices, importBlocker, mapperColumns, rowEdit, rowEditPatch } from './mobileImport.logic';

const format = moneyFormat();
const row: DraftImportRow = {
  date: '2026-12-08',
  payee: 'DARF Unificado',
  memo: 'Pagamento',
  outflowCents: 17831,
  inflowCents: 0,
  originalPayee: 'DARF Unificado',
  payeeId: null,
  included: true,
};

test('importBlocker names the one thing missing', () => {
  expect(importBlocker({ hasAccount: true, included: 3 })).toBeNull();
  expect(importBlocker({ hasAccount: false, included: 3 })).toBe('Choose the account to import into');
  expect(importBlocker({ hasAccount: true, included: 0 })).toBe('Select at least one transaction');
});

describe('accountChoices', () => {
  const accounts = ['a', 'b', 'c', 'd', 'e', 'f'].map((id) => ({ id, closed: id === 'b' }));
  const ids = (r: { rows: { id: string }[] }) => r.rows.map((a) => a.id).join('');

  test('the lead comes first, closed accounts never show, the rest wait behind "Show all"', () => {
    const r = accountChoices(accounts, { leadId: 'e', selectedId: 'e', showAll: false });
    expect(ids(r)).toBe('eac');
    expect(r.hidden).toBe(2);
    expect(ids(accountChoices(accounts, { leadId: 'e', selectedId: 'e', showAll: true }))).toBe('eacdf');
  });

  test('the selected account stays visible', () => {
    expect(ids(accountChoices(accounts, { leadId: 'e', selectedId: 'f', showAll: false }))).toBe('eacf');
  });

  test('a short list has no "Show all"', () => {
    expect(accountChoices(accounts.slice(0, 5), { leadId: null, selectedId: null, showAll: false })).toMatchObject({ hidden: 0 });
  });
});

describe('rowEditPatch', () => {
  const edit = rowEdit(row, format);

  test('an untouched edit changes nothing', () => {
    expect(rowEditPatch(row, edit, format)).toEqual({
      patch: { date: row.date, memo: row.memo, payee: row.payee, payeeId: null },
    });
  });

  test('amount and direction are separate: typing digits keeps an outflow an outflow', () => {
    expect(rowEditPatch(row, { ...edit, amount: '200' }, format)).toMatchObject({ patch: { outflowCents: 20000, inflowCents: 0 } });
    expect(rowEditPatch(row, { ...edit, isOutflow: false }, format)).toMatchObject({ patch: { outflowCents: 0, inflowCents: 17831 } });
  });

  test('says what is wrong', () => {
    expect(rowEditPatch(row, { ...edit, date: '45/12' }, format)).toEqual({ error: 'date' });
    expect(rowEditPatch(row, { ...edit, amount: '' }, format)).toEqual({ error: 'amount' });
  });

  test('with Hide Amounts on, the dots never become an amount', () => {
    const masked = moneyFormat(DEFAULT_FMT_PREFS, true);
    const result = rowEditPatch(row, { ...rowEdit(row, masked), memo: 'x' }, masked);
    expect(result).toEqual({ patch: { date: row.date, memo: 'x', payee: row.payee, payeeId: null } });
  });
});

describe('mapperColumns', () => {
  const text = 'Dia;Quem;Valor\n;Loja;-10\n01/12/2026;Loja 2;-5';

  test('header names with the first value found under each', () => {
    expect(mapperColumns(text, { delimiter: ';', headerRow: 0 })).toEqual([
      { index: 0, label: 'Dia', sample: '01/12/2026' },
      { index: 1, label: 'Quem', sample: 'Loja' },
      { index: 2, label: 'Valor', sample: '-10' },
    ]);
  });

  test('no header: numbered columns', () => {
    expect(mapperColumns('01/12/2026;-5', { delimiter: ';', headerRow: -1 })).toEqual([
      { index: 0, label: 'Column 1', sample: '01/12/2026' },
      { index: 1, label: 'Column 2', sample: '-5' },
    ]);
  });
});
