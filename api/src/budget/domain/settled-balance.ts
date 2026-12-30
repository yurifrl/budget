/**
 * Settled balance — the figure the bank itself shows for an account
 * (budget-hr6q).
 *
 * The app's working balance is cleared + uncleared, and the bank's is not: the
 * bank counts a pending row it has already committed (an installment it billed
 * to the card, a payment it received) and leaves out a pending single purchase
 * (an authorization the merchant has not captured yet). The gap is exactly
 * those lone authorizations, so:
 *
 *   settled = cleared + Σ(pending rows that are committed)
 *
 * With nothing pending-but-committed, settled equals the working balance.
 *
 * "Committed" is read off the row itself, never off an amount or a payee: the
 * bank's card data says it is an installment (`@shared/domain/installments`,
 * the same rule the register's derived installments use), and a card payment
 * arrives as a transfer leg (`transfer_transaction_id`) from the account that
 * pays it. Either way the row needs the bank behind it — its own bank row, or
 * its transfer peer's, since a payment is usually synced on one side only. A
 * hand-entered pending row has neither and is never committed, and a manual
 * transfer between two accounts is not a bank event at all.
 */
import { installmentMeta, type InstallmentFacts } from '@shared/domain/installments';

/** One live, pending (`uncleared`), non-upcoming ledger row of an account. */
export interface PendingRow {
  /** Signed milliunits. */
  amount: number;
  /** The row is a leg of a transfer between two budget accounts. */
  transferred: boolean;
  /** The bank sent this row; false for a manual one. */
  fromBank: boolean;
  /** The bank sent the other leg of its transfer. */
  peerFromBank?: boolean;
  /** The bank's card data of the row; null when it sent none. */
  installment?: InstallmentFacts | null;
}

/** Whether the bank has already committed this pending row, so it counts in its balance. */
export function isCommittedPending(row: PendingRow): boolean {
  if (!row.fromBank && !row.peerFromBank) return false;
  if (row.transferred) return true;
  return row.installment != null && installmentMeta(row.installment) !== null;
}

/** `clearedBalance` plus the committed part of `pending`, in milliunits. */
export function settledBalance(clearedBalance: number, pending: readonly PendingRow[]): number {
  let total = clearedBalance;
  for (const row of pending) if (isCommittedPending(row)) total += row.amount;
  return total;
}
