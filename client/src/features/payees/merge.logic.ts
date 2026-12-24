/**
 * Pure rules of merging payees (single delete fallback and multi-select):
 * which rows take part in the selection, which payee is kept by default,
 * what the dialog previews and sends, and the small messages of the merge
 * history and its undo. Wire-typed, so it lives beside the screen.
 */

import type { PayeeMergeUndoResult } from '@/budget/data/api';
import type { PayeeAdminRow } from '@/budget/data/rows';
import { displaySystemName } from '@/domain/systemNames';
import { t } from './i18n';
import type { PayeeMergeHistoryRow } from './mergeHistory.api';

/** Only live, non-transfer payees can be merged (the server refuses transfer payees). */
export function isSelectablePayee(payee: Pick<PayeeAdminRow, 'deleted' | 'transfer_account_id'>): boolean {
  return !payee.deleted && payee.transfer_account_id === null;
}

/** The rows of the list that take part in multi-select. */
export function selectablePayees(rows: readonly PayeeAdminRow[]): PayeeAdminRow[] {
  return rows.filter(isSelectablePayee);
}

/**
 * The payee kept when the dialog opens: the one with the most transactions
 * (ties keep the first in the given order). Null for an empty group.
 */
export function defaultKeptId(payees: readonly Pick<PayeeAdminRow, 'id' | 'transaction_count'>[]): string | null {
  let kept: Pick<PayeeAdminRow, 'id' | 'transaction_count'> | null = null;
  for (const payee of payees) {
    if (!kept || payee.transaction_count > kept.transaction_count) kept = payee;
  }
  return kept?.id ?? null;
}

export function conflictingAnswers(group: readonly Pick<PayeeAdminRow, 'answer'>[]) {
  const answers = new Set<string>();
  for (const { answer } of group) {
    if (answer?.kind === 'category') answers.add('category:' + answer.category_id);
    if (answer?.kind === 'transfer') answers.add('transfer:' + (answer.account_id ?? ''));
  }
  return answers.size > 1;
}

export interface MergePreviewRow {
  id: string;
  from: string;
  to: string;
}

/** One preview line per merged payee: its shown name and the kept payee's shown name. */
export function mergePreviewRows(
  payees: readonly PayeeAdminRow[],
  keepId: string | null,
  keptName: string,
): MergePreviewRow[] {
  if (!keepId) return [];
  const kept = payees.find((p) => p.id === keepId);
  if (!kept) return [];
  const to = displaySystemName(keptName.trim() || kept.name);
  return payees
    .filter((p) => p.id !== keepId)
    .map((p) => ({ id: p.id, from: displaySystemName(p.name), to }));
}

export interface MergeRequest {
  targetPayeeId: string;
  sourcePayeeIds: string[];
  name?: string;
}

/**
 * What the dialog sends, or null when the merge cannot run: fewer than two
 * payees, no kept payee, or an empty name. `name` is only sent when it
 * differs from the kept payee's stored name.
 */
export function mergeRequest(
  payees: readonly Pick<PayeeAdminRow, 'id' | 'name'>[],
  keepId: string | null,
  name: string,
): MergeRequest | null {
  if (!keepId || payees.length < 2) return null;
  const kept = payees.find((p) => p.id === keepId);
  if (!kept) return null;
  const trimmed = name.trim();
  if (!trimmed) return null;
  const sourcePayeeIds = payees.filter((p) => p.id !== keepId).map((p) => p.id);
  if (sourcePayeeIds.length === 0) return null;
  return {
    targetPayeeId: keepId,
    sourcePayeeIds,
    ...(trimmed !== kept.name ? { name: trimmed } : {}),
  };
}

/** "A, B → X" for one history row, with system names shown in the active language. */
export function mergeHistoryNames(row: Pick<PayeeMergeHistoryRow, 'sources' | 'target_name'>): string {
  const target = displaySystemName(row.target_name);
  const sources = row.sources.map((s) => displaySystemName(s.name));
  if (sources.length === 0) return target;
  return t('history.names', { sources: sources.join(', '), target });
}

/** The toast after undoing a merge. */
export function mergeUndoneMessage(result: Pick<PayeeMergeUndoResult, 'restored_payees'>): string {
  return result.restored_payees > 0
    ? t('merge.undone', { count: result.restored_payees })
    : t('merge.undoneNothing');
}
