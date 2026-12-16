import { describe, expect, test } from 'bun:test';

import type { TransferSuggestion } from '@/budget/data/api';

import { includedRows, initialTarget, otherSuggestions, sourceTargets, transferSources } from './transferSources.logic';

const leg = (id: string, over: Partial<TransferSuggestion['leg']> = {}): TransferSuggestion['leg'] => ({
  transaction_id: id,
  account_id: 'nubank',
  account_name: 'Nubank Conta',
  date: '2026-11-03',
  amount: 200_000,
  payee_name: 'Transferência Recebida',
  bank_label: 'Same person transfer',
  untouched: true,
  bank_text: 'Transferência Recebida|YURI FREIRE LIMA',
  named_account_id: null,
  ...over,
});
const oneSide = (id: string, over: Partial<TransferSuggestion['leg']> = {}): TransferSuggestion => ({
  id,
  confidence: 'one_side',
  basis: 'unmatched',
  leg: leg(id, over),
  candidates: [],
});

describe('transfer sources', () => {
  test('one card per account, direction and bank text (case and spaces ignored), most rows first, then newest, then by account', () => {
    const sources = transferSources([
      oneSide('a', { date: '2026-11-01' }),
      oneSide('b', { date: '2026-11-20', amount: 700_000 }),
      oneSide('c', { bank_text: ' Transferência Recebida|Yuri Freire Lima ', date: '2026-10-05' }),
      oneSide('d', { amount: -50_000, bank_text: 'Transferência enviada|YURI FREIRE LIMA' }),
      oneSide('e', { account_id: 'itau', account_name: 'Itau Conta', amount: -10_000, bank_text: 'Pix enviado Yuri Freire Lima' }),
    ]);
    expect(sources.map((s) => [s.accountName, s.direction, s.rows.map((r) => r.transaction_id)])).toEqual([
      ['Nubank Conta', 'in', ['b', 'a', 'c']],
      ['Itau Conta', 'out', ['e']],
      ['Nubank Conta', 'out', ['d']],
    ]);
    const [big] = sources;
    expect(big).toMatchObject({
      text: 'Transferência Recebida|YURI FREIRE LIMA',
      rule: { matchType: 'is', text: 'Transferência Recebida|YURI FREIRE LIMA' },
      total: 20_000 + 70_000 + 20_000,
      firstDate: '2026-10-05',
      lastDate: '2026-11-20',
    });
  });

  test('a row without a bank text is a source of its own, with no rule, named by its payee', () => {
    const sources = transferSources([oneSide('a', { bank_text: null }), oneSide('b', { bank_text: null })]);
    expect(sources).toHaveLength(2);
    expect(sources[0]).toMatchObject({ rule: null, text: 'Transferência Recebida' });
  });

  test('pairs, choices and refused pairs are not sources', () => {
    const sure: TransferSuggestion = { ...oneSide('p'), confidence: 'sure', basis: 'unique', candidates: [{ ...leg('q', { account_id: 'itau', amount: -200_000 }), days_apart: 0 }] };
    expect(transferSources([sure])).toEqual([]);
    expect(otherSuggestions([sure, oneSide('a')]).map((s) => s.id)).toEqual(['p']);
  });

  test('the account the rows name is picked first, when it can take them', () => {
    const [s] = transferSources([oneSide('a', { named_account_id: 'empresa' }), oneSide('b', { named_account_id: 'empresa' }), oneSide('c', { named_account_id: 'itau' })]);
    expect(s!.namedAccountId).toBe('empresa');
    const accounts = [
      { id: 'nubank', onBudget: true, group: 'CASH' },
      { id: 'empresa', onBudget: true, group: 'CASH' },
      { id: 'old', onBudget: true, group: 'CLOSED' },
      { id: 'tracking', onBudget: false, group: 'TRACKING' },
    ];
    const targets = sourceTargets(accounts, s!);
    expect(targets.map((a) => a.id)).toEqual(['empresa']);
    expect(initialTarget(s!, targets)).toBe('empresa');
    expect(initialTarget({ namedAccountId: 'old' }, targets)).toBeNull();
  });

  test('rows left out are not assigned', () => {
    const [s] = transferSources([oneSide('a'), oneSide('b')]);
    expect(includedRows(s!, new Set(['a'])).map((r) => r.transaction_id)).toEqual(['b']);
  });
});
