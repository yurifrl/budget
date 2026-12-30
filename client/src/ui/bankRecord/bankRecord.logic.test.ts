import { afterEach, describe, expect, test } from 'bun:test';

import { bankRecordSchema, type BankRecord } from '@shared/contracts/budget/bank-record';
import { NO_BANK_FIELDS, type BankFields } from '@shared/domain/field-rule';
import { setLocale } from '@shared/i18n';

import { formatTimestamp, moneyFormat } from '@/domain/format';

import { bankRecordGroups, bankRecordText, bankSaid } from './bankRecord.logic';

const fmt = moneyFormat();
const NOTHING: BankRecord = { text: null, bank: null, card: null, payer: null, receiver: null, file: null, other_party: null };
const shown = (record: Partial<BankRecord>) =>
  Object.fromEntries(bankRecordGroups({ ...NOTHING, ...record }, fmt).map((group) => [group.key, Object.fromEntries(group.lines.map((line) => [line.key, line.value]))]));

afterEach(() => setLocale('en'));

describe('bankRecordGroups', () => {
  test('every stored field has a line', () => {
    const keysOf = (part: 'bank' | 'card' | 'payer' | 'file') => Object.keys(bankRecordSchema.shape[part].unwrap().shape);
    // `document_type` follows from the document; the total stands next to the number of the installment.
    // What was sent repeats a line in the bank's own spelling.
    const without: Record<string, string[]> = { payer: ['document_type'], card: ['total_installments'] };
    for (const part of ['bank', 'card', 'payer', 'file'] as const) {
      const filled = Object.fromEntries(keysOf(part).map((key) => [key, '7']));
      const lines = bankRecordGroups({ ...NOTHING, [part]: { ...filled, document: 'x', merchant_cnpj: 'x', type: 'x', status: 'x', description_raw: 'x' } } as unknown as BankRecord, fmt).flatMap((group) => group.lines);
      expect(lines.map((line) => line.key).sort()).toEqual(keysOf(part).filter((key) => !without[part]?.includes(key) && !/^(sent|counterparty)_/.test(key)).sort());
      expect(new Set(lines.map((line) => line.key)).size).toBe(lines.length);
    }
  });

  test('a card installment: words for the codes, money and dates in the budget format', () => {
    expect(
      shown({
        text: 'LOJA 02/06',
        bank: { status: 'POSTED', type: 'DEBIT', description_raw: ' LOJA 02/06 ', balance: 1_200_500, bank_time: '2026-11-03T15:04:05+00:00', merchant_cnpj: '03007331000141' },
        card: { installment_number: 2, total_installments: 6, total_amount: 273_600, purchase_date: '2026-10-03' },
      }),
    ).toEqual({
      bank: { text: 'LOJA 02/06', type: 'Money out', status: 'Settled', bank_time: formatTimestamp(fmt, '2026-11-03T15:04:05+00:00'), balance: fmt.formatMoney(120_050) },
      merchant: { merchant_cnpj: '03.007.331/0001-41' },
      card: { installment_number: '2 of 6', total_amount: fmt.formatMoney(27_360), purchase_date: fmt.formatDate('2026-10-03') },
    });
  });

  test('the full text only when it says more; an unknown code as the bank sent it', () => {
    expect(shown({ text: 'PIX', bank: { description_raw: 'PIX ENVIADO ANA', status: 'SCHEDULED' } })).toEqual({
      bank: { text: 'PIX', description_raw: 'PIX ENVIADO ANA', status: 'SCHEDULED' },
    });
  });

  test('both sides, or the other party when they were not sent', () => {
    const party = { name: 'Ana', document: '12345678844', document_type: 'cpf' as const };
    expect(shown({ payer: party, other_party: { direction: 'payer', ...party } })).toEqual({ payer: { name: 'Ana', document: '123.456.788-44' } });
    const [group] = bankRecordGroups({ ...NOTHING, file: { source: 'contabilizei' }, other_party: { direction: 'payer', ...party } }, fmt);
    expect(group).toMatchObject({ key: 'other', title: 'Other party (paid)' });
  });

  test('a row of a file', () => {
    expect(shown({ text: 'Mercado', file: { source: 'nubank', line_number: 3, original_line: '2026-11-03,Mercado,10' } })).toEqual({
      file: { text: 'Mercado', source: 'nubank', line_number: '3', original_line: '2026-11-03,Mercado,10' },
    });
  });

  test('nothing sent, no group; hidden amounts stay hidden', () => {
    expect(bankRecordGroups(NOTHING, fmt)).toEqual([]);
    expect(bankRecordGroups({ ...NOTHING, bank: {} }, fmt)).toEqual([]);
    const masked = moneyFormat(undefined, true);
    expect(bankRecordGroups({ ...NOTHING, bank: { balance: 1000 } }, masked)[0]!.lines[0]!.value).toBe(masked.formatMoney(100));
  });

  test('as text, in the language of the app', () => {
    setLocale('pt-BR');
    expect(bankRecordText(bankRecordGroups({ ...NOTHING, bank: { status: 'PENDING' }, receiver: { name: 'Loja' } }, fmt))).toBe('Do banco\nSituação: Pendente\n\nQuem recebeu\nNome: Loja');
  });
});

describe('what the sheet of a row says', () => {
  const ana = { name: 'Ana', document: '12345678844', document_type: 'cpf' as const };
  const shop = { name: 'Loja', document: '54066665000127', document_type: 'cnpj' as const, bank_code: '341', ispb: '60701190', branch: '0001' };
  const record = { text: 'PIX', bank: { status: 'POSTED', category: 'Transfers', operation_type: 'PIX' }, card: null, payer: ana, receiver: shop, file: null, other_party: { direction: 'receiver' as const, ...shop } };
  const keys = (said: ReturnType<typeof bankSaid>) => said.original.map((group) => [group.key, ...group.lines.map((line) => line.key)]);

  test('no field twice: the original is what the named fields leave', () => {
    const fields: BankFields = { ...NO_BANK_FIELDS, source: 'bank', direction: 'receiver', ...shop, account_number: null, category: 'Transfers', operation_type: 'PIX' };
    const said = bankSaid({ bank_fields: fields, bank_record: record }, fmt);
    expect(said.known.map((known) => known.field)).toEqual(expect.arrayContaining(['name', 'document', 'bank', 'branch', 'category', 'operation_type']));
    // The payer is not the party named, so its fields stay; the second code of the named bank says more than the first.
    expect(keys(said)).toEqual([['bank', 'text', 'status'], ['payer', 'name', 'document'], ['receiver', 'ispb']]);
  });

  test('everything when no field is named, nothing when the API sends no record', () => {
    const said = bankSaid({ bank_fields: NO_BANK_FIELDS, bank_record: record }, fmt);
    expect(said.known).toEqual([]);
    expect(keys(said).map(([group]) => group)).toEqual(['bank', 'payer', 'receiver']);
    expect(bankSaid({ bank_fields: NO_BANK_FIELDS, bank_record: undefined }, fmt)).toEqual({ known: [], original: [] });
  });
});
