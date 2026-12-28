/** Pure rules of the phone import page: the bottom bar, the account order, the row editor and the mapper's columns. */

import type { MoneyFormat } from '@/domain/format';
import type { Cents } from '@/domain/types';
import { t } from '../i18n';
import { parseCsv, type CsvMapping, type DraftImportRow } from '../parsers';

/** Why the Import button cannot be pressed yet; null = it can. */
export function importBlocker(s: { hasAccount: boolean; included: number }): string | null {
  if (s.included === 0) return t('bar.needRows');
  if (!s.hasAccount) return t('bar.needAccount');
  return null;
}

/** Accounts listed before "Show all". */
export const ACCOUNTS_SHOWN = 3;

/**
 * The account rows to show. `leadId` (the account the list opened with) comes
 * first and stays there, so rows do not jump under the finger; the selected
 * one is never hidden behind "Show all".
 */
export function accountChoices<A extends { id: string; closed: boolean }>(
  accounts: readonly A[],
  { leadId, selectedId, showAll }: { leadId: string | null; selectedId: string | null; showAll: boolean },
): { rows: A[]; hidden: number } {
  const open = accounts.filter((a) => !a.closed);
  const ordered = [...open.filter((a) => a.id === leadId), ...open.filter((a) => a.id !== leadId)];
  // One hidden account would cost the same row as the button that shows it.
  if (showAll || ordered.length <= ACCOUNTS_SHOWN + 1) return { rows: ordered, hidden: 0 };
  const rows = ordered.filter((a, i) => i < ACCOUNTS_SHOWN || a.id === selectedId);
  return { rows, hidden: ordered.length - rows.length };
}

/** The row editor's fields as typed. */
export interface RowEdit {
  date: string;
  memo: string;
  /** Unsigned; `isOutflow` carries the direction (iOS's decimal keypad has no minus). */
  amount: string;
  isOutflow: boolean;
  payee: string;
  payeeId: string | null;
}

type Format = Pick<MoneyFormat, 'formatDate' | 'formatAmount' | 'parseDateInput' | 'parseMoney' | 'masked'>;

export function rowEdit(row: DraftImportRow, format: Format): RowEdit {
  return {
    date: format.formatDate(row.date),
    memo: row.memo,
    amount: format.formatAmount(row.outflowCents || row.inflowCents),
    isOutflow: row.outflowCents > 0,
    payee: row.payee,
    payeeId: row.payeeId,
  };
}

/** The edit as a change to the row, or what is wrong with it. */
export function rowEditPatch(
  row: DraftImportRow,
  edit: RowEdit,
  format: Format,
): { patch: Partial<DraftImportRow> } | { error: 'date' | 'amount' } {
  const date = format.parseDateInput(edit.date.trim());
  if (!date) return { error: 'date' };
  const patch: Partial<DraftImportRow> = { date, memo: edit.memo.trim(), payee: edit.payee, payeeId: edit.payeeId };
  // Hide Amounts shows dots here: the amount cannot have been edited.
  if (format.masked) return { patch };
  const before = rowEdit(row, format);
  if (edit.amount === before.amount && edit.isOutflow === before.isOutflow) return { patch };
  const cents: Cents = Math.abs(format.parseMoney(edit.amount));
  if (cents === 0) return { error: 'amount' };
  return { patch: { ...patch, outflowCents: edit.isOutflow ? cents : 0, inflowCents: edit.isOutflow ? 0 : cents } };
}

/** A file column as the mapper offers it: its header (or number) and the first value under it. */
export interface MapperColumn {
  index: number;
  label: string;
  sample: string;
}

export function mapperColumns(rawText: string | null, mapping: Pick<CsvMapping, 'delimiter' | 'headerRow'>): MapperColumn[] {
  if (!rawText) return [];
  const rows = parseCsv(rawText, mapping.delimiter);
  const header = mapping.headerRow >= 0 ? rows[mapping.headerRow] : undefined;
  const body = rows.slice(mapping.headerRow + 1);
  return (header ?? body[0] ?? []).map((cell, index) => ({
    index,
    label: (header ? cell.replace(/^\uFEFF/, '').trim() : '') || t('mapping.column', { n: index + 1 }),
    sample: body.map((r) => r[index]?.trim()).find((v) => v) ?? '',
  }));
}
