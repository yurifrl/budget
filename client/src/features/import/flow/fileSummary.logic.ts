/** What a parsed statement file is: its bank format, its totals and the key its account is remembered under. */

import type { ImportRow } from '@/domain/importTypes';
import type { Cents } from '@/domain/types';
import type { StatementMetadata, StatementSource } from '../parsers';
import { t } from '../i18n';

export type StatementFormat = 'contabilizei' | 'nubank-conta' | 'nubank-fatura' | 'itau-extrato' | 'itau-fatura' | 'csv';

const FORMAT_OF: Record<StatementSource, StatementFormat> = {
  contabilizei: 'contabilizei',
  'nubank-conta': 'nubank-conta',
  'nubank-fatura': 'nubank-fatura',
  'itau-extrato-txt': 'itau-extrato',
  'itau-extrato-xls': 'itau-extrato',
  'itau-fatura-xls': 'itau-fatura',
  csv: 'csv',
  'csv-mapped': 'csv',
};

export interface FileSummary {
  format: StatementFormat;
  /** Remembers the account of the next file like this one; null = nothing tells such files apart. */
  memoryKey: string | null;
  count: number;
  from: string;
  to: string;
  inflowCents: Cents;
  outflowCents: Cents;
}

type ParsedRow = ImportRow & { metadata?: StatementMetadata };

/**
 * A bank's own format names the account by itself. "Generic CSV" is any bank,
 * so it is told apart by its header; a file without one is not remembered.
 */
export function statementMemoryKey(row: ParsedRow): string | null {
  const format = formatOf(row);
  if (format !== 'csv') return format;
  const header = Object.keys(row.metadata?.columns ?? {});
  if (header.length === 0 || header.every((h) => /^column \d+$/.test(h))) return null;
  return `csv:${header.join('|').toLowerCase()}`;
}

function formatOf(row: ParsedRow): StatementFormat {
  return row.metadata ? FORMAT_OF[row.metadata.source] : 'csv';
}

export function rowTotals(rows: readonly Pick<ImportRow, 'inflowCents' | 'outflowCents'>[]) {
  const totals = { inflowCents: 0, outflowCents: 0 };
  for (const row of rows) {
    totals.inflowCents += row.inflowCents;
    totals.outflowCents += row.outflowCents;
  }
  return totals;
}

/** Totals over every row of the file, as parsed; null for no rows. */
export function fileSummary(rows: readonly ParsedRow[]): FileSummary | null {
  if (rows.length === 0) return null;
  const first = rows[0];
  const summary: FileSummary = {
    format: formatOf(first),
    memoryKey: statementMemoryKey(first),
    count: rows.length,
    from: first.date,
    to: first.date,
    ...rowTotals(rows),
  };
  for (const row of rows) {
    if (row.date < summary.from) summary.from = row.date;
    if (row.date > summary.to) summary.to = row.date;
  }
  return summary;
}

export function formatLabel(format: StatementFormat): string {
  switch (format) {
    case 'contabilizei':
      return t('format.contabilizei');
    case 'nubank-conta':
      return t('format.nubankConta');
    case 'nubank-fatura':
      return t('format.nubankFatura');
    case 'itau-extrato':
      return t('format.itauExtrato');
    case 'itau-fatura':
      return t('format.itauFatura');
    case 'csv':
      return t('format.csv');
  }
}
