/**
 * Phantom pending installments after an early payment.
 *
 * When a card installment purchase is paid early ("DESC ANTECIPA PARCELAS"),
 * Itaú bills the remaining installments at once, yet keeps listing the
 * original installment as PENDING under another bank id (e.g.
 * "PortovalleAcabame 04/04" POSTED 2026-09-06 and PENDING 2026-11-05, same
 * amount). Importing that copy would count the installment twice, so the sync
 * skips a PENDING installment whose purchase (purchaseDate + description stem
 * + total) and installment number are already POSTED on the same account.
 */
import type { Queryable } from '../core/db';
import { installmentStem, paidInstallmentKey, readInstallmentMeta } from '@shared/domain/installments';
import { postedInstallmentDescriptions } from './ledger-reads';
import type { TypedRow } from './provider-rows';
import type { AggregatedTransaction } from './types';

/** A row written by the pull that is running. */
export interface PulledRow extends TypedRow {
  description: string;
}

/** Why the sync skipped such a row (job log). */
export const PAID_INSTALLMENT_REASON = 'installment already paid';

/**
 * True when `txn` is a PENDING installment already imported as POSTED into `accountId`. `pulled`: the rows of the account this
 * pull wrote before it, by transaction id; their columns are stored after the whole pull, so what they say now is read from them.
 */
export async function isPaidInstallmentCopy(db: Queryable, accountId: string, txn: AggregatedTransaction, pulled: ReadonlyMap<string, PulledRow>): Promise<boolean> {
  const meta = readInstallmentMeta(txn.raw);
  if (!meta || meta.posted) return false;
  const key = paidInstallmentKey(accountId, meta.purchaseDate, installmentStem(txn.description, meta.number, meta.total), meta.number, meta.total);
  const now = [...pulled.values()].flatMap((row) => {
    const other = readInstallmentMeta(row.raw);
    const same = other?.posted && other.number === meta.number && other.total === meta.total && other.purchaseDate === meta.purchaseDate;
    return same ? [row.description] : [];
  });
  const posted = [...now, ...(await postedInstallmentDescriptions(db, accountId, meta, [...pulled.keys()]))];
  return posted.some(
    (d) => paidInstallmentKey(accountId, meta.purchaseDate, installmentStem(d, meta.number, meta.total), meta.number, meta.total) === key,
  );
}
