/**
 * Statement metadata — the original row a parsed transaction came from, kept
 * so payee rules can match on what the bank wrote (metadata match rules,
 * `@shared/domain/metadata-match`), not only on the trimmed payee text.
 *
 * Opt-in per parse call (`{ metadata: true }`): without it the parsers return
 * exactly the rows they always did. A row then also carries `originalLine`, the
 * file's own text of it, sent apart from the metadata and stored as one column.
 * Metadata values are JSON only, keys are stable:
 * - `source`: which parser read the row;
 * - `line`: 1-based line (CSV/TXT) or sheet row (XLS) in the file;
 * - `columns`: header → raw cell string, untrimmed (header names trimmed, BOM
 *   dropped; an empty or missing header is `column <n>`, a repeated one gets
 *   ` (2)`, ` (3)`, …);
 * - `description`: the full original description cell, newlines included;
 * - source-specific fields (see each source).
 */

import type { ImportParseResult, ImportRow } from '@/domain/importTypes';

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

export type StatementSource =
  | 'contabilizei'
  | 'nubank-conta'
  | 'nubank-fatura'
  | 'itau-extrato-txt'
  | 'itau-extrato-xls'
  | 'itau-fatura-xls'
  | 'csv'
  | 'csv-mapped';

export interface StatementMetadata {
  [key: string]: JsonValue;
  source: StatementSource;
  line: number;
  columns: Record<string, string>;
  description: string;
}

/** Options every statement parser accepts. */
export interface ParseOptions {
  /** Attach {@link StatementMetadata} to each row (default false). */
  metadata?: boolean;
}

export interface ImportRowWithMetadata extends ImportRow {
  /** Present only when the parse ran with `{ metadata: true }`. */
  metadata?: StatementMetadata;
  /** The record (CSV) or line (TXT) as written, or {@link sheetLine}; present with `metadata`. */
  originalLine?: string;
}

export interface ParsedStatement extends ImportParseResult {
  rows: ImportRowWithMetadata[];
}

/** A raw cell as the sources see it: CSV/TXT text, or a SheetJS value. */
export type RawCell = string | number | Date | null | undefined;

function cellText(cell: RawCell): string {
  if (cell == null) return '';
  if (cell instanceof Date) return cell.toISOString();
  return String(cell);
}

/** A sheet row has no line of text: its cells joined by tabs, empty trailing cells dropped. */
export function sheetLine(cells: readonly RawCell[]): string {
  return cells.map(cellText).join('\t').replace(/\t+$/, '');
}

/** Stable column names for a header row (see the module doc). */
export function columnNames(header: readonly RawCell[], width: number): string[] {
  const names: string[] = [];
  const seen = new Map<string, number>();
  for (let i = 0; i < Math.max(header.length, width); i++) {
    const base = cellText(header[i]).replace(/^\uFEFF/, '').trim() || `column ${i + 1}`;
    const count = (seen.get(base) ?? 0) + 1;
    seen.set(base, count);
    names.push(count === 1 ? base : `${base} (${count})`);
  }
  return names;
}

/** One row's cells keyed by its header ({@link columnNames}). */
export function rowColumns(header: readonly RawCell[], cells: readonly RawCell[]): Record<string, string> {
  const names = columnNames(header, cells.length);
  const columns: Record<string, string> = {};
  names.forEach((name, i) => {
    columns[name] = cellText(cells[i]);
  });
  return columns;
}

/** Build one row's metadata from its header and cells. */
export function statementMetadata(
  source: StatementSource,
  line: number,
  header: readonly RawCell[],
  cells: readonly RawCell[],
  description: RawCell,
  extra: Record<string, JsonValue> = {},
): StatementMetadata {
  return { ...extra, source, line, columns: rowColumns(header, cells), description: cellText(description) };
}

/** `row` with `metadata` and `originalLine` attached when the caller asked for them. */
export function withMetadata<R extends ImportRow>(
  row: R,
  opts: ParseOptions,
  originalLine: string,
  build: () => StatementMetadata,
): R & { metadata?: StatementMetadata; originalLine?: string } {
  return opts.metadata === true ? { ...row, metadata: build(), originalLine: originalLine.replace(/^\uFEFF/, '') } : row;
}
