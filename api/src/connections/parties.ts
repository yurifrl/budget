/**
 * Which side of a payment is ours. Pure.
 *
 * The sign of the amount says where we should be: the receiver of money in, the payer of money out. Some banks repeat the
 * original payer and receiver on a refund, so there the sign points at the shop. The holder of the bank account confirms the
 * sign or corrects it; what neither can tell is not stored, because a wrong other party is worse for matching than none.
 */
import { compareDocuments, compareIdentity, type AccountIdentity, type OtherParty } from '@shared/domain/bank-identity';

export interface Sides {
  payer: AccountIdentity | null;
  receiver: AccountIdentity | null;
}

interface Decision {
  own: AccountIdentity | null;
  other: OtherParty | null;
  decided: boolean;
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
 * Without a holder nothing is decided. `decided` is false when sides were sent but none of this tells them apart: then `other:
 * null` does not mean there is none. `own` is then still our side by the sign: the evidence the holder is found from.
 */
export function decideSides({ payer, receiver }: Sides, amount: number, holder: AccountIdentity | null): Decision {
  const bySign = amount >= 0 ? ({ own: receiver, other: payer, direction: 'payer' } as const) : ({ own: payer, other: receiver, direction: 'receiver' } as const);
  if (!holder) return { own: bySign.own, other: null, decided: !payer && !receiver };
  const party = (side: AccountIdentity | null, direction: OtherParty['direction']): OtherParty | null => {
    if (!side) return null;
    const { holderName, ...fields } = side;
    return { ...fields, direction, name: holderName };
  };
  const own = isHolder(bySign.own, holder);
  const other = isHolder(bySign.other, holder);
  if (own !== 'yes' && other === 'yes') return { own: bySign.other, other: party(bySign.own, bySign.direction === 'payer' ? 'receiver' : 'payer'), decided: true };
  if (own === 'yes' || bySign.own === null || (own === 'unknown' && other === 'no')) return { own: bySign.own, other: party(bySign.other, bySign.direction), decided: true };
  return { own: null, other: null, decided: false };
}

/** Is this party on the side of the payment its direction names? Names count only where no number does. */
export function stillSent(party: OtherParty, sides: Sides): boolean {
  const side = sides[party.direction];
  if (!side) return false;
  const { document, bank, accountNumber } = compareIdentity(party, side).fields;
  if ([document, bank, accountNumber].includes('conflict')) return false;
  if (document === 'match' || accountNumber === 'match') return true;
  if (party.name !== null || side.holderName !== null) return party.name === side.holderName;
  return party.bankCode === side.bankCode && party.ispb === side.ispb && party.branch === side.branch;
}

/**
 * Does a stored other party stay when the bank's new object gives none? One the bank did not send (`before`: the sides stored
 * until now) is from a file and always does. The bank's own stays only when nothing could be decided and nothing speaks against
 * the earlier decision: the bank still sends it on that side, the money moves the same way, and it is not the holder. The holder's
 * document on both sides says nothing: they are two accounts of the same person. The account's own branch and number always do.
 */
export function partyStays(
  party: OtherParty,
  { before, now, decided, sameSign, holder }: { before: Sides; now: Sides; decided: boolean; sameSign: boolean; holder: AccountIdentity | null },
): boolean {
  if (!stillSent(party, before)) return true;
  const isPerson = (side: Pick<AccountIdentity, 'document' | 'documentType'> | null) => !!side && !!holder && compareDocuments(side, holder).result === 'match';
  const opposite = now[party.direction === 'payer' ? 'receiver' : 'payer'];
  const isAccount = !!holder && compareIdentity({ ...party, document: null, documentType: null }, holder).kind === 'full';
  return !decided && sameSign && stillSent(party, now) && !isAccount && (!isPerson(party) || isPerson(opposite));
}
