/**
 * An account's identity as a person edits it: which fields there are and how a
 * typed value becomes the stored one. The normalizers of ./bank-identity decide
 * what is readable; the form and the API both go through here, so they accept
 * and refuse the same text.
 */
import { normalizeAccountNumber, normalizeBankCode, normalizeBranch, normalizeDocument, normalizeHolderName } from './bank-identity';

/** The fields that have a source of their own. `bank` is the bank code and the ISPB together. */
export const IDENTITY_FIELDS = ['holderName', 'document', 'bank', 'branch', 'accountNumber'] as const;
export type IdentityField = (typeof IDENTITY_FIELDS)[number];

/** Who gave a value: `bank` (sync may replace it) or `user` (sync must not, also when it was cleared). */
export const IDENTITY_SOURCES = ['bank', 'user'] as const;
export type IdentitySource = (typeof IDENTITY_SOURCES)[number];

const NORMALIZERS: Record<IdentityField, (text: string) => string | null> = {
  holderName: normalizeHolderName,
  document: (text) => normalizeDocument(text)?.document ?? null,
  bank: normalizeBankCode,
  branch: normalizeBranch,
  accountNumber: normalizeAccountNumber,
};

/** The stored form of a typed value; null for a blank one (cleared); undefined when it cannot be read. */
export function readIdentityText(field: IdentityField, text: string | null): string | null | undefined {
  if (text === null || !text.trim()) return null;
  return NORMALIZERS[field](text) ?? undefined;
}
