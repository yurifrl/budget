/**
 * Transfer payee syntax — the canonical naming for account-transfer payees.
 *
 * A transfer between two budget accounts is recorded as a pair of mirrored
 * transactions whose payee names the OTHER account: "Transfer : <name>". The
 * zero-sum engine reads `Transaction.transferAccountId` (the server's pointer);
 * the import/export pipeline uses this naming for pairing and validation.
 *
 * SHARED CONTRACT — consumed by data/mapping, transfer/payload and
 * transfer/transfer.
 */

/** Exact prefix a transfer payee starts with. */
export const TRANSFER_PAYEE_PREFIX = 'Transfer : ';

/** Matches a transfer payee; capture group 1 is the peer account name. */
export const TRANSFER_PAYEE_RE = /^Transfer\s*:\s*(.+)$/;

/** Transfer payee naming: "Transfer : <account name>". */
export function transferPayeeName(accountName: string): string {
  return `${TRANSFER_PAYEE_PREFIX}${accountName}`;
}

/**
 * True when `payee` names an ON-budget account in `accounts`: the money stays
 * inside the budget, so the row needs no category (the engine skips it too).
 */
export function isInternalTransferPayee(
  payee: string,
  accounts: readonly { name: string; onBudget: boolean }[],
): boolean {
  // Trimmed: "Transfer : Savings " means Savings.
  const peer = TRANSFER_PAYEE_RE.exec(payee)?.[1]?.trim().toLowerCase();
  return peer !== undefined && accounts.some((a) => a.onBudget && a.name.toLowerCase() === peer);
}

/**
 * THE definition of a transfer that needs no category: the row points at
 * another account (`peerAccountId`: the server's transfer pointer, which a
 * transfer payee sets) and that account is on budget, so the money stays inside
 * the budget. A transfer to an off-budget account leaves the budget and keeps
 * its category. Same outcome as the register always had (it looked at the peer
 * only). Never read from the payee text.
 */
export function isTransferToOnBudget(
  accounts: readonly { id: string; onBudget: boolean }[],
  accountId: string,
  peerAccountId: string | null | undefined,
): boolean {
  if (!peerAccountId || peerAccountId === accountId) return false;
  return !!accounts.find((a) => a.id === peerAccountId)?.onBudget;
}

/**
 * The pairs "Transfer" on one card links, from the row each of its rows would be paired with. A row is in one pair only: when two
 * rows want the same other side, the first gets it. The card counts with this and the server links with it, so both agree.
 */
export function cardLinks(rowIds: readonly string[], partnerOf: (id: string) => string | null | undefined): { pairs: [string, string][]; linked: Set<string> } {
  const taken = new Set<string>();
  const pairs: [string, string][] = [];
  for (const id of rowIds) {
    const other = partnerOf(id);
    if (!other || taken.has(id) || taken.has(other)) continue;
    taken.add(id).add(other);
    pairs.push([id, other]);
  }
  return { pairs, linked: new Set(rowIds.filter((id) => taken.has(id))) };
}
