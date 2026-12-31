/**
 * Phantom pending installments after an early payment.
 *
 * When a card installment purchase is paid early ("DESC ANTECIPA PARCELAS"),
 * Itaú bills the remaining installments at once, yet keeps listing the
 * original installment as PENDING under another bank id (e.g.
 * "PortovalleAcabame 04/04" POSTED 2026-09-06 and PENDING 2026-11-05, same
 * amount). Importing that copy would count the installment twice, so the sync
 * skips a PENDING installment whose purchase (purchaseDate + description stem
 * + total) and installment number are already POSTED for the same bank
 * account, wherever the person moved that row (budget-kzix).
 */
import type { Queryable } from '../core/db';
import { installmentStem, paidInstallmentKey, readInstallmentMeta, type InstallmentMeta } from '@shared/domain/installments';
import { countDeletedImports, listPostedInstallments } from './ledger-reads';
import type { AggregatedTransaction } from './types';

/** Why the sync skipped such a row (job log). */
export const PAID_INSTALLMENT_REASON = 'installment already paid';

const keyOf = (accountId: string, { purchaseDate, number, total }: InstallmentMeta, description: string): string =>
  paidInstallmentKey(accountId, purchaseDate, installmentStem(description, number, total), number, total);

/** Milliunits two rows of one installment may differ by: the rounding of a split price. */
const SAME_AMOUNT_WITHIN = 50;

/**
 * Tells whether a row of the pull is a PENDING installment whose POSTED one was sent in the same pull or is stored, for the bank
 * account linked to `account`. A paid one the person deleted does not count. What the pull says goes before what is stored: a
 * row's stored columns are those of the pull before. Two purchases of one shop and day are told apart by the amount.
 */
export function paidInstallmentCheck(account: { id: string; budgetId: string; provider: string }, pull: readonly AggregatedTransaction[]) {
  const posted = new Map<string, Map<string, number>>();
  for (const txn of pull) {
    const meta = readInstallmentMeta(txn.raw);
    if (!meta?.posted) continue;
    const key = keyOf(account.id, meta, txn.description);
    posted.set(key, (posted.get(key) ?? new Map<string, number>()).set(txn.externalId, txn.amount));
  }
  const sent = pull.map((txn) => txn.externalId);
  return async (db: Queryable, txn: AggregatedTransaction): Promise<boolean> => {
    const meta = readInstallmentMeta(txn.raw);
    if (!meta || meta.posted) return false;
    const key = keyOf(account.id, meta, txn.description);
    const sameAmount = (amount: number) => Math.abs(amount - txn.amount) <= SAME_AMOUNT_WITHIN;
    const now = [...(posted.get(key) ?? [])].filter(([, amount]) => sameAmount(amount)).map(([id]) => id);
    if (now.length > 0 && (await countDeletedImports(db, account.budgetId, account.provider, now)) < now.length) return true;
    return (await listPostedInstallments(db, account.id, meta, sent)).some((row) => keyOf(account.id, meta, row.description) === key && sameAmount(row.amount));
  };
}
