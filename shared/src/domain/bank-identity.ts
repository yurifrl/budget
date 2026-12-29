/**
 * Bank identity: who holds an account and who is on the other side of a
 * transaction, in one form for every source (Pluggy, statement files, typed by
 * the user), and the comparison of the two.
 *
 * Stored form (tables `account_identities` and `transaction_other_parties`,
 * migration 0014): no punctuation, one character per position, `*` for a
 * position the bank hid, so "which digits are hidden" survives. The normalizers
 * return null for a value that is absent, unreadable or has no visible
 * position: all of those mean "not sent".
 *
 * | field         | form                                              | example                             |
 * |---------------|---------------------------------------------------|-------------------------------------|
 * | document      | 11 (cpf) or 14 (cnpj) positions                   | `***.***.**8-44` -> `********844`   |
 * | bankCode      | COMPE, 3 digits                                   | `1` -> `001`                        |
 * | ispb          | 8 digits                                          | `0` -> `00000000` (Banco do Brasil) |
 * | branch        | 4 positions, zero-padded, no check digit          | `1` -> `0001`, `1234-5` -> `1234`   |
 * | accountNumber | check digit included, no leading zeros, X allowed | `0010946-6` -> `109466`             |
 */

/** A position the bank hid. */
export const HIDDEN = '*';

export type DocumentType = 'cpf' | 'cnpj';
/** Which side of the payment the other party is on: it paid (money in) or received (money out). */
export type PartyDirection = 'payer' | 'receiver';

/** The fields the comparison reads, in stored form; null = not sent. */
export interface ComparableIdentity {
  document: string | null;
  documentType: DocumentType | null;
  bankCode: string | null;
  ispb: string | null;
  branch: string | null;
  accountNumber: string | null;
}

/** Who holds one of the budget's accounts. */
export interface AccountIdentity extends ComparableIdentity {
  holderName: string | null;
}

/** The other side of one transaction. */
export interface OtherParty extends ComparableIdentity {
  direction: PartyDirection;
  name: string | null;
}

type Raw = string | number | null | undefined;

const text = (value: Raw): string => (value == null ? '' : String(value).trim().toUpperCase());
const hasVisible = (value: string): boolean => /[^*]/.test(value);
const allZeros = (value: string): boolean => /^0+$/.test(value);

/**
 * A CPF or CNPJ, plain or masked. The length says which; `type` (the source's
 * own label, any case) only helps with a plain number that lost its leading
 * zeros. A CNPJ may have letters in its first 12 positions.
 */
export function normalizeDocument(value: Raw, type?: string | null): { document: string; documentType: DocumentType } | null {
  let document = text(value).replace(/[\s./-]/g, '');
  const label = text(type);
  if (/^\d{8,}$/.test(document)) {
    if (label === 'CPF') document = document.padStart(11, '0');
    if (label === 'CNPJ') document = document.padStart(14, '0');
  }
  if (!hasVisible(document) || allZeros(document)) return null;
  if (/^[0-9*]{11}$/.test(document)) return { document, documentType: 'cpf' };
  if (/^[0-9A-Z*]{12}[0-9*]{2}$/.test(document)) return { document, documentType: 'cnpj' };
  return null;
}

/** The bank's 3-digit COMPE code. Banks never hide it, so a masked one is unreadable. */
export function normalizeBankCode(value: Raw): string | null {
  const code = text(value).replace(/^0+(?=\d)/, '');
  return /^\d{1,3}$/.test(code) && code !== '0' ? code.padStart(3, '0') : null;
}

/** The bank's 8-digit ISPB. All zeros is a real one (Banco do Brasil). */
export function normalizeIspb(value: Raw): string | null {
  const ispb = text(value);
  return /^\d{1,8}$/.test(ispb) ? ispb.padStart(8, '0') : null;
}

/**
 * The branch (agência) without its check digit: what follows a hyphen, or the
 * fifth position once leading zeros are gone (a branch has 4).
 */
export function normalizeBranch(value: Raw): string | null {
  const main = text(value).split('-')[0]!.replace(/[\s.]/g, '');
  if (!/^[0-9*]+X?$/.test(main)) return null;
  let branch = main.replace(/X$/, '').replace(/^0+/, '');
  if (branch.length === 5) branch = branch.slice(0, 4);
  if (branch.length > 4 || !hasVisible(branch)) return null;
  return branch.padStart(4, '0');
}

/**
 * The account number with its check digit, which is its last position with or
 * without a hyphen. A combined "bank/branch/account" is not split here: it is
 * unreadable (null), the caller passes the account part.
 */
export function normalizeAccountNumber(value: Raw): string | null {
  const account = text(value).replace(/[\s.-]/g, '').replace(/^0+/, '');
  return /^[0-9*]*[0-9X*]$/.test(account) && hasVisible(account) ? account : null;
}

/** A person's or company's name, spaces collapsed; the bank's casing is kept. */
export function normalizeHolderName(value: string | null | undefined): string | null {
  return value?.replace(/\s+/g, ' ').trim() || null;
}

/** `not_sent`: nothing to compare (a side is absent, or no position is visible in both). Never a conflict. */
export type FieldComparison = 'match' | 'not_sent' | 'conflict';
export const COMPARED_FIELDS = ['document', 'bankCode', 'ispb', 'branch', 'accountNumber'] as const;
export type ComparedField = (typeof COMPARED_FIELDS)[number];

/**
 * - `full`: branch and account number match, nothing conflicts.
 * - `weak`: not full, but bank code and document match and nothing conflicts.
 * - `none`: anything else.
 */
export type IdentityMatchKind = 'full' | 'weak' | 'none';

export interface IdentityComparison {
  kind: IdentityMatchKind;
  fields: Record<ComparedField, FieldComparison>;
}

/**
 * Position by position from the right, so check digits line up. Positions one
 * value has and the other lacks must be zero or hidden: `*****417` agrees with
 * `109417` (padded to 00109417), `*17` does not (its account has 3 positions).
 */
function comparePositions(a: string | null, b: string | null): FieldComparison {
  if (a === null || b === null) return 'not_sent';
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  const extra = long.length - short.length;
  if (/[^0*]/.test(long.slice(0, extra))) return 'conflict';
  let compared = false;
  for (let i = 0; i < short.length; i++) {
    const x = short[i];
    const y = long[extra + i];
    if (x === HIDDEN || y === HIDDEN) continue;
    if (x !== y) return 'conflict';
    compared = true;
  }
  return compared ? 'match' : 'not_sent';
}

function compareDocuments(a: ComparableIdentity, b: ComparableIdentity): FieldComparison {
  if (a.document === null || b.document === null) return 'not_sent';
  // A person is not a company, whatever is hidden.
  if (a.documentType !== b.documentType) return 'conflict';
  return comparePositions(a.document, b.document);
}

/**
 * Does the other party of a transaction look like this account? Both sides in
 * stored form (the normalizers above). Names are not compared: banks shorten
 * and spell them differently, so they are for the user to read. Says nothing
 * about other accounts that may fit too: that is the matcher's question.
 */
export function compareIdentity(party: ComparableIdentity, account: ComparableIdentity): IdentityComparison {
  const fields: Record<ComparedField, FieldComparison> = {
    document: compareDocuments(party, account),
    bankCode: comparePositions(party.bankCode, account.bankCode),
    ispb: comparePositions(party.ispb, account.ispb),
    branch: comparePositions(party.branch, account.branch),
    accountNumber: comparePositions(party.accountNumber, account.accountNumber),
  };
  let kind: IdentityMatchKind = 'none';
  if (!Object.values(fields).includes('conflict')) {
    if (fields.branch === 'match' && fields.accountNumber === 'match') kind = 'full';
    else if (fields.bankCode === 'match' && fields.document === 'match') kind = 'weak';
  }
  return { kind, fields };
}
