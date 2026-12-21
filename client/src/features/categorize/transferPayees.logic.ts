/**
 * Pure view rules of the Transfers tab's payee cards (budget-8l4p): how the
 * tab counts them, which accounts can be the default other side, which rows
 * have no other side at all, and the short match label of one row.
 *
 * Wire-typed, so it lives beside the screen (`*.logic.ts`).
 */

import type { TransferPayeeGroup, TransferPayeeRow } from '@/budget/data/api';
import type { Account } from '@/domain/types';

import { t } from './i18n';

/** The Transfers tab's count: payees with waiting rows, and those rows. */
export interface TransferPayeeCount {
  payees: number;
  transactions: number;
}

export function payeeCount(groups: readonly TransferPayeeGroup[]): TransferPayeeCount {
  return {
    payees: groups.length,
    transactions: groups.reduce((sum, g) => sum + g.rows.length, 0),
  };
}

/**
 * "12 payees / 340 transactions": the one way the tab is counted, wherever it
 * appears (the tab label, the header subtitle, the empty-queue note).
 */
export function transferCountLabel(count: TransferPayeeCount): string {
  return t('transferPayee.count', {
    payees: t('transferPayee.payees', { count: count.payees }),
    transactions: t('transferPayee.transactions', { count: count.transactions }),
  });
}

/** Accounts a missing other side can be created in: open, on budget, not closed. */
export function targetAccounts(accounts: readonly Account[]): Account[] {
  return accounts.filter((a) => a.onBudget && a.group !== 'CLOSED');
}

/**
 * The account the card's "Transfer with" picker starts on: the payee's current
 * default account when it is a usable target, else the account Jev suggests
 * for its unmatched rows, else none.
 */
export function defaultTransferAccount(
  group: Pick<TransferPayeeGroup, 'answer' | 'suggested_account_id'>,
  targets: readonly Pick<Account, 'id'>[],
): string | null {
  const usable = (id: string | null | undefined): id is string => !!id && targets.some((a) => a.id === id);
  if (group.answer?.kind === 'transfer' && usable(group.answer.account_id)) return group.answer.account_id;
  return usable(group.suggested_account_id) ? group.suggested_account_id : null;
}

/** A row with no possible other side in the budget (the only ones "create the other side" may touch). */
export function isUnmatchedRow(row: Pick<TransferPayeeRow, 'matched' | 'candidate_count'>): boolean {
  return !row.matched && row.candidate_count === 0;
}

/** The ids "create the other side in account A" sends: the card's unmatched rows. */
export function unmatchedRowIds(group: Pick<TransferPayeeGroup, 'rows'>): string[] {
  return group.rows.filter(isUnmatchedRow).map((row) => row.transaction_id);
}

/** Short match label of one row on the card. */
export function rowMatchLabel(row: Pick<TransferPayeeRow, 'matched' | 'candidate_count'>): string {
  if (row.matched) return t('transferPayee.rowMatched');
  if (row.candidate_count > 0) return t('transferPayee.rowAmbiguous');
  return t('transferPayee.rowUnmatched');
}
