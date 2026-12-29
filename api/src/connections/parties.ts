/**
 * Which side of a payment is ours. Pure.
 *
 * The sign of the amount says where we should be: the receiver of money in, the payer of money out. Some banks repeat the
 * original payer and receiver on a refund, so there the sign points at the shop. The holder of the bank account confirms the
 * sign or corrects it; what neither can tell is not stored, because a wrong other party is worse for matching than none.
 */
import { compareIdentity, type AccountIdentity, type OtherParty } from '@shared/domain/bank-identity';

export interface Sides {
  payer: AccountIdentity | null;
  receiver: AccountIdentity | null;
}

/** Is this side the holder's account? `no`: it is somebody else. */
function isHolder(side: AccountIdentity | null, holder: AccountIdentity): 'yes' | 'no' | 'unknown' {
  if (!side) return 'unknown';
  const { fields, kind } = compareIdentity(side, holder);
  if (fields.document === 'conflict') return 'no';
  if (fields.document === 'not_sent') return kind === 'full' ? 'yes' : fields.accountNumber === 'conflict' ? 'no' : 'unknown';
  // The holder's document at another bank or account may be another account of the same person.
  return fields.bank === 'conflict' || fields.accountNumber === 'conflict' ? 'unknown' : 'yes';
}

/**
 * `amount`: signed, as the bank sent it. `holder`: who holds the bank account the row came from, null when not known yet.
 *  1. Our side by the sign is the holder: the sign is right.
 *  2. The other side is the holder: the parties are repeated from the original payment, so they swap.
 *  3. Our side is absent or says too little: the other side stands, unless it says too little too. A lone other side stands.
 *  4. Our side is somebody else and so may be the other: no other party.
 * Without a holder nothing is decided. `own` is then still our side by the sign: the evidence the holder is found from.
 */
export function decideSides({ payer, receiver }: Sides, amount: number, holder: AccountIdentity | null): { own: AccountIdentity | null; other: OtherParty | null } {
  const bySign = amount >= 0 ? ({ own: receiver, other: payer, direction: 'payer' } as const) : ({ own: payer, other: receiver, direction: 'receiver' } as const);
  if (!holder) return { own: bySign.own, other: null };
  const party = (side: AccountIdentity | null, direction: OtherParty['direction']): OtherParty | null => {
    if (!side) return null;
    const { holderName, ...fields } = side;
    return { ...fields, direction, name: holderName };
  };
  const own = isHolder(bySign.own, holder);
  const other = isHolder(bySign.other, holder);
  if (own !== 'yes' && other === 'yes') return { own: bySign.other, other: party(bySign.own, bySign.direction === 'payer' ? 'receiver' : 'payer') };
  if (own === 'yes' || bySign.own === null || (own === 'unknown' && other === 'no')) return { own: bySign.own, other: party(bySign.other, bySign.direction) };
  return { own: null, other: null };
}
