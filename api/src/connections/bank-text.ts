/**
 * The bank's own text of a transaction, read out of the provider's stored object (`connection_transactions.raw_payload`).
 * For the backfill of `bank_text` only: everything that asks "what text did the bank send for this row" reads that column. An
 * adapter resolves a transaction's `description` as `typeof raw.description === 'string'` trimmed (Pluggy:
 * `(txn.description ?? '').trim()`), so a backfilled text is the one the sync would have recorded.
 * `adapters/pluggy/index.test.ts` checks the two agree.
 *
 * Null when the object does not say (no object stored, or no string `description` in it: rows older than raw storage).
 */
export function rawBankText(raw: unknown): string | null {
  if (raw === null || typeof raw !== 'object') return null;
  const description = (raw as { description?: unknown }).description;
  return typeof description === 'string' ? description.trim() : null;
}
