import { afterEach, describe, expect, test } from 'bun:test';

import type { DuplicatePair, DoubleTransfer } from '@/budget/data/api';
import { setLocale } from '@shared/i18n';

import { answeredText, duplicateCards, undoneText } from './duplicates.logic';

const date = (iso: string) => iso.split('-').reverse().join('/');
const categoryName = (id: string) => `Categoria ${id}`;
const side = (id: string, day: string, payee: string | null, bankText: string | null = null) => ({
  transaction_id: id,
  date: `2026-12-${day}`,
  amount: -1_250_000,
  payee_id: null,
  payee_name: payee,
  bank_text: bankText,
});
const PAIR: DuplicatePair = {
  account_id: 'a1',
  account_name: 'Conta Exemplo',
  source: 'by_hand',
  reconciliation: side('own', '10', 'Transfer : Poupança Exemplo'),
  bank: side('bank', '12', 'Pix enviado Ana Exemplo'),
  days_apart: 2,
  loses_category_id: null,
  other_side_waits: false,
  loses_memo: false,
  other_account_id: 'a2',
  other_account_name: 'Poupança Exemplo',
};
const TRANSFER: DoubleTransfer = {
  from_account_id: 'a1',
  from_account_name: 'Conta Exemplo',
  to_account_id: 'a2',
  to_account_name: 'Poupança Exemplo',
  amount: 800_000,
  loses_category_id: null,
  loses_memo: false,
  by_hand: { out_transaction_id: 'h1', in_transaction_id: 'h2', out_date: '2026-12-05', in_date: '2026-12-05' },
  bank: { out_transaction_id: 'b1', in_transaction_id: 'b2', out_date: '2026-12-05', in_date: '2026-12-07' },
};
const card = (over: Partial<DuplicatePair> = {}) => duplicateCards([], [{ ...PAIR, ...over }], date, categoryName)[0]!;

afterEach(() => setLocale('en'));

describe('the cards', () => {
  test('one row: its account, signed amount, date and payee of both, what keeping does', () => {
    expect(card()).toEqual({
      key: 'own:bank',
      target: { kind: 'row', ownId: 'own', bankId: 'bank' },
      accounts: ['Conta Exemplo'],
      amount: -1_250_000,
      source: 'by_hand',
      own: [
        { label: 'Date', value: '10/12/2026', differs: true },
        { label: 'Payee', value: 'Transfer : Poupança Exemplo', differs: true },
      ],
      bank: [
        { label: 'Date', value: '12/12/2026', differs: true },
        { label: 'Payee', value: 'Pix enviado Ana Exemplo', differs: true },
      ],
      keepLabel: 'Keep this one',
      keepEffect: 'Keeping it deletes the other row. The transfer with Poupança Exemplo stays.',
      keepLosses: [],
    });
  });

  test('a transfer that waits is not said to stay, and a category that goes is named', () => {
    const pair = { other_side_waits: true, loses_category_id: 'c1' };
    expect(card(pair)).toMatchObject({
      keepEffect: 'Keeping this one deletes the other row. This one then waits for the other side in Poupança Exemplo.',
      keepLosses: ['The category Categoria c1 is removed.'],
    });
    setLocale('pt-BR');
    expect(card(pair)).toMatchObject({
      keepEffect: 'Manter esta exclui a outra linha. Esta fica aguardando o outro lado em Poupança Exemplo.',
      keepLosses: ['A categoria Categoria c1 é removida.'],
    });
  });

  test('a memo that goes is said, after a category that goes', () => {
    expect(card({ loses_memo: true }).keepLosses).toEqual(['The memo of the other row is removed.']);
    setLocale('pt-BR');
    expect(card({ loses_memo: true, loses_category_id: 'c1' }).keepLosses).toEqual([
      'A categoria Categoria c1 é removida.',
      'A observação da outra linha é removida.',
    ]);
  });

  test('the same day is not marked as different', () => {
    expect(card({ bank: { ...PAIR.bank, date: '2026-12-10' } }).bank.map((f) => f.differs)).toEqual([false, true]);
  });

  test('a bank row without a payee shows the bank text, else says there is none', () => {
    expect(card({ bank: side('bank', '12', null, 'PIX 123') }).bank[1]!.value).toBe('PIX 123');
    expect(card({ bank: side('bank', '12', null) }).bank[1]!.value).toBe('No payee');
  });

  test('the transfer payee is written in the language of the person', () => {
    setLocale('pt-BR');
    expect(card().own[1]).toEqual({ label: 'Favorecido', value: 'Transferência : Poupança Exemplo', differs: true });
  });

  test('a whole transfer comes first, with both accounts, and names the two money-out rows', () => {
    const cards = duplicateCards([TRANSFER], [PAIR], date, categoryName);
    expect(cards.map((c) => c.key)).toEqual(['h1:b1', 'own:bank']);
    expect(cards[0]).toMatchObject({
      target: { kind: 'transfer', ownId: 'h1', bankId: 'b1' },
      accounts: ['Conta Exemplo', 'Poupança Exemplo'],
      amount: 800_000,
      source: 'by_hand',
      own: [
        { label: 'Conta Exemplo', value: '05/12/2026', differs: false },
        { label: 'Poupança Exemplo', value: '05/12/2026', differs: true },
      ],
      bank: [
        { label: 'Conta Exemplo', value: '05/12/2026', differs: false },
        { label: 'Poupança Exemplo', value: '07/12/2026', differs: true },
      ],
      keepLabel: 'Keep these',
      keepEffect: 'Keeping them deletes the two rows entered by hand.',
      keepLosses: [],
    });
    const loss = () => duplicateCards([{ ...TRANSFER, loses_memo: true, loses_category_id: 'c2' }], [], date, categoryName)[0]!.keepLosses;
    expect(loss()).toEqual(['The category Categoria c2 of the row entered by hand is removed.', 'The memo of the rows entered by hand is removed.']);
    setLocale('pt-BR');
    expect(loss()).toEqual(['A categoria Categoria c2 da linha lançada à mão é removida.', 'A observação das linhas lançadas à mão é removida.']);
  });
});

describe('the toast', () => {
  const row = { kind: 'row', ownId: 'own', bankId: 'bank' } as const;
  test('after an answer', () => {
    expect(answeredText('keep', row)).toBe('Kept the row from the bank');
    expect(answeredText('keep', { ...row, kind: 'transfer' })).toBe('Kept the rows from the bank');
    expect(answeredText('dismiss', { ...row, kind: 'transfer' })).toBe('Marked as not the same');
  });

  test('after Undo, and when nothing was taken back', () => {
    expect(undoneText({ undone: true, reason: null })).toEqual({ text: 'Undone' });
    expect(undoneText({ undone: false, reason: 'already_undone' })).toEqual({ text: 'Undone' });
    expect(undoneText({ undone: false, reason: 'changed' })).toEqual({ text: 'Not undone: one of the rows changed since.', failed: true });
  });
});
