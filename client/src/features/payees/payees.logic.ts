/**
 * Pure rules of the Manage Payees screen: merge candidates, what a rename
 * commit actually sends, what a saved answer did, and the small view strings
 * (the list groups and the renaming rules are in renameRules.logic.ts).
 * Wire-typed (PayeeAdminRow), so it lives beside the screen rather
 * than in domain/.
 */

import type { PayeeAnswerResult } from '@/budget/data/api';
import type { PayeeAdminRow } from '@/budget/data/rows';
import type { PayeeAnswer } from '@shared/domain/payees';
import type { MoneyFormat } from '@/domain/format';
import { t } from './i18n';

/** Why a row the answer could have filled was left alone -> the line that says so. */
const SKIPPED_LINE = {
  set_by_hand: 'answer.skipped.setByHand',
  already_answered: 'answer.skipped.alreadyAnswered',
  no_longer_waiting: 'answer.skipped.noLongerWaiting',
  not_a_transfer: 'answer.skipped.notATransfer',
  other_side_gone: 'answer.skipped.otherSideGone',
  not_found: 'answer.skipped.notFound',
} as const;

/**
 * What saving an answer did, one sentence per fact: that the answer the payee
 * had (`previous`) is gone, and that clearing a transfer answer keeps the pairs
 * it linked (budget-kgyk); what it filled, what the
 * old answer had filled and is waiting again, the rows that need the person
 * (more than one other side, or none yet), the rows left alone and why, and
 * what is still waiting above the step's cap. A step that changed nothing
 * says so rather than showing an empty card.
 */
export function answerResultLines(result: PayeeAnswerResult, previous: PayeeAnswer | null): string[] {
  const lines: string[] = [];
  if (result.answer === null && previous !== null) {
    lines.push(t('answer.result.removed'));
    if (previous.kind === 'transfer') lines.push(t('answer.result.linksStay'));
  }
  if (result.filled > 0) lines.push(t('answer.result.filled', { count: result.filled }));
  if (result.reopened > 0) lines.push(t('answer.result.reopened', { count: result.reopened }));
  if (result.ambiguous > 0) lines.push(t('answer.result.ambiguous', { count: result.ambiguous }));
  if (result.unmatched > 0) lines.push(t('answer.result.unmatched', { count: result.unmatched }));
  for (const skipped of result.skipped) {
    if (skipped.count > 0) lines.push(t(SKIPPED_LINE[skipped.reason], { count: skipped.count }));
  }
  if (result.remaining > 0) lines.push(t('answer.result.remaining', { count: result.remaining }));
  return lines.length > 0 ? lines : [t('answer.result.nothing')];
}

/** Merge targets: other live, non-transfer payees in the budget. */
export function mergeCandidatesFor(all: PayeeAdminRow[], selected: PayeeAdminRow | null): PayeeAdminRow[] {
  return selected ? all.filter((p) => p.id !== selected.id && !p.deleted && p.transfer_account_id === null) : [];
}

/** The name a rename commit sends, or null when there is nothing to rename. */
export function renameToCommit(draft: string | null, currentName: string): string | null {
  if (draft == null) return null;
  const name = draft.trim();
  if (!name || name === currentName) return null;
  return name;
}

/** "3 transactions · last used 2026-01-02" / "0 transactions · never used". */
export function activityLine(
  payee: Pick<PayeeAdminRow, 'transaction_count' | 'last_used_date'>,
  /** The person's date format (`useMoneyFormat()`); without it the date is ISO. */
  fmt?: Pick<MoneyFormat, 'formatDate'>,
): string {
  const count = payee.transaction_count;
  return payee.last_used_date
    ? t('activity.lastUsed', { count, date: (fmt?.formatDate ?? ((iso: string) => iso))(payee.last_used_date.slice(0, 10)) })
    : t('activity.neverUsed', { count });
}

/** Pages of a paginated table; an empty table still has page 1. */
export function pageCount(total: number, pageSize: number): number {
  return Math.max(1, Math.ceil(total / pageSize));
}
