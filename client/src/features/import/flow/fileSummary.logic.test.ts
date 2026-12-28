import { describe, expect, test } from 'bun:test';

import { emptyMapping, parseMappedCsv, parseStatementFile } from '../parsers';
import { fileSummary, formatLabel } from './fileSummary.logic';

const parse = (name: string, text: string) => parseStatementFile(name, { bytes: new Uint8Array(), text }, { metadata: true }).rows;

const CONTABILIZEI = [
  'Data,Categoria,Lançamento,Descrição,Entrada,Saída,Saldo do dia',
  '08/12/2026,Pessoa Jurídica,Pagamento,DARF Unificado,-,"R$ 178,31","R$ 0,00"',
  '05/12/2026,Pessoa Jurídica,PIX,CLIENTE,"R$ 12.500,00",-,"R$ 0,00"',
].join('\n');

describe('fileSummary', () => {
  test('format, count, date range whatever the file order, and both totals', () => {
    expect(fileSummary(parse('x.csv', CONTABILIZEI))).toEqual({
      format: 'contabilizei',
      memoryKey: 'contabilizei',
      count: 2,
      from: '2026-12-05',
      to: '2026-12-08',
      inflowCents: 1250000,
      outflowCents: 17831,
    });
  });

  test('no rows, no summary', () => {
    expect(fileSummary([])).toBeNull();
  });

  test('generic CSVs are remembered by their header, so two banks do not share an account', () => {
    const a = fileSummary(parse('a.csv', 'Date,Payee,Memo,Outflow,Inflow\n2026-12-01,Shop,,10.00,'));
    const b = fileSummary(parse('b.csv', 'Date,Payee,Notes,Outflow,Inflow\n2026-12-01,Shop,,10.00,'));
    expect(a?.format).toBe('csv');
    expect(a?.memoryKey).toStartWith('csv:date|');
    expect(a?.memoryKey).not.toBe(b?.memoryKey);
  });

  test('a mapped file without a header is not remembered', () => {
    const mapping = { ...emptyMapping(), headerRow: -1, columns: { ...emptyMapping().columns, date: 0, amount: 1 } };
    const { rows } = parseMappedCsv('01/12/2026,"-10,00"', mapping, { metadata: true });
    expect(rows).toHaveLength(1);
    expect(fileSummary(rows)?.memoryKey).toBeNull();
  });

  test('formatLabel names the bank', () => {
    expect(formatLabel('contabilizei')).toBe('Contabilizei');
    expect(formatLabel('itau-fatura')).toBe('Itaú card bill');
  });
});
