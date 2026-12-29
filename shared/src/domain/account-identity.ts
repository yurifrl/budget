/**
 * An account's identity as a person edits it: which fields there are and how a
 * typed value becomes the stored one. The normalizers of ./bank-identity decide
 * what is readable; the form and the API both go through here, so they accept
 * and refuse the same text.
 */
import { HIDDEN, normalizeAccountNumber, normalizeBankCode, normalizeBranch, normalizeDocument, normalizeHolderName } from './bank-identity';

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

const CPF_WEIGHTS = [11, 10, 9, 8, 7, 6, 5, 4, 3, 2];
const CNPJ_WEIGHTS = [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2];

/**
 * Do the last two digits of a stored CPF or CNPJ fit the rest? True when a
 * position is hidden: then nobody can tell. For what a person types only; what
 * a bank sends is stored as sent. A letter of an alphanumeric CNPJ counts as its
 * character code minus 48 (Receita Federal), which for a digit is the digit.
 */
export function documentCheckDigitsFit(document: string): boolean {
  if (document.includes(HIDDEN)) return true;
  // 111.111.111-11 passes the sum and is never issued.
  if (new Set(document).size === 1) return false;
  const weights = document.length === 11 ? CPF_WEIGHTS : CNPJ_WEIGHTS;
  const digits = [...document].map((char) => char.charCodeAt(0) - 48);
  return [digits.length - 2, digits.length - 1].every((at) => {
    const sum = weights.slice(weights.length - at).reduce((total, weight, i) => total + weight * digits[i]!, 0);
    return digits[at] === (sum % 11 < 2 ? 0 : 11 - (sum % 11));
  });
}
