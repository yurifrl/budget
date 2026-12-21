/**
 * Pure view rules of the None tab's payee cards (budget-2ddn): grouping the
 * unsuggested rows by payee, their total and date range, and the tab count.
 *
 * Wire-typed, so it lives beside the screen (`*.logic.ts`).
 */

import type { CategorizeQueueRow } from '@/budget/data/api';

import { t } from './i18n';

/** The key of the one group holding rows with no payee at all. */
export const NO_PAYEE_KEY = '__no_payee__';

/** One card on the None tab: a payee and its waiting rows. */
export interface NonePayeeGroup {
  key: string;
  payeeId: string | null;
  payee: string | null;
  rows: CategorizeQueueRow[];
  /** Signed sum of the group's amounts, in milliunits. */
  total: number;
  /** First and last date in the group (YYYY-MM-DD). */
  from: string;
  to: string;
}

/** The None tab's count: payees (cards) with waiting rows, and those rows. */
export interface NoneCount {
  payees: number;
  transactions: number;
}

/**
 * Group the None rows by payee: one group per `payee_id`, rows with no payee
 * in one group answered row by row only. Sorted by row count desc, then the
 * payee name.
 */
export function groupNoneRows(rows: readonly CategorizeQueueRow[]): NonePayeeGroup[] {
  const byKey = new Map<string, { payeeId: string | null; payee: string | null; rows: CategorizeQueueRow[] }>();
  for (const row of rows) {
    const key = row.payee_id ?? NO_PAYEE_KEY;
    const existing = byKey.get(key);
    if (existing) {
      existing.rows.push(row);
    } else {
      byKey.set(key, { payeeId: row.payee_id, payee: row.payee, rows: [row] });
    }
  }
  const groups: NonePayeeGroup[] = [];
  for (const [key, g] of byKey) {
    const first = g.rows[0];
    let total = 0;
    let from = first.date;
    let to = first.date;
    for (const row of g.rows) {
      total += row.amount;
      if (row.date < from) from = row.date;
      if (row.date > to) to = row.date;
    }
    groups.push({ key, payeeId: g.payeeId, payee: g.payee, rows: g.rows, total, from, to });
  }
  groups.sort((a, b) => b.rows.length - a.rows.length || (a.payee ?? '').localeCompare(b.payee ?? ''));
  return groups;
}

/** How the None tab counts its groups for the tab label. */
export function noneCount(groups: readonly NonePayeeGroup[]): NoneCount {
  return {
    payees: groups.length,
    transactions: groups.reduce((sum, group) => sum + group.rows.length, 0),
  };
}

/** Whether every waiting None row is on the page (loaded count reaches the queue count). */
export function noneAllLoaded(count: NoneCount, total: number): boolean {
  return count.transactions >= total;
}

/**
 * The None tab's label: payees and waiting rows once all rows are loaded;
 * while only part of the queue is on the page, the whole-queue row count, so
 * loaded payee figures are not presented as the whole truth.
 */
export function noneCountLabel(count: NoneCount, total: number): string | number {
  if (!noneAllLoaded(count, total)) return total;
  return t('none.count', {
    payees: t('none.payees', { count: count.payees }),
    transactions: t('none.transactions', { count: count.transactions }),
  });
}
