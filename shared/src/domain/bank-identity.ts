/**
 * Bank identity: who holds an account and who is on the other side of a
 * transaction, in one form for every source (Pluggy, statement files, typed by
 * the user), and the comparison of the two.
 *
 * Stored form (tables `account_identities` and `transaction_other_parties`,
 * migrations 0014 and 0015): no punctuation, one character per position, `*` for a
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
 * | accountNumber | no leading zeros; `-` before a KNOWN check digit  | `0010946-6` -> `10946-6`            |
 *
 * An account number without a hyphen (`109466`) may or may not end in its
 * check digit; the source did not say. The hyphen is the one mark kept, because
 * without it `1234-1` and an account `12341` sent without check digit would be
 * the same value.
 */

import { bankCodeOfIspb, ispbOfBankCode } from './bank-codes';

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

/** Trimmed, upper case, every bullet-like mask character as `*`. */
const text = (value: Raw): string => (value == null ? '' : String(value).trim().toUpperCase().replace(/[•●#]/g, HIDDEN));
/** Two or more X in a row are a mask; a single X can be a real letter or check digit. */
const maskRuns = (value: string): string => value.replace(/X{2,}/g, (run) => HIDDEN.repeat(run.length));
const hasVisible = (value: string): boolean => /[^*]/.test(value);
const allZeros = (value: string): boolean => /^0+$/.test(value);

/**
 * A CPF or CNPJ, plain or masked. The length says which; `type` (the source's
 * own label, any case) only helps with a plain number that lost its leading
 * zeros. A CNPJ may have letters in its first 12 positions, so there only a run
 * of X is read as a mask.
 */
export function normalizeDocument(value: Raw, type?: string | null): { document: string; documentType: DocumentType } | null {
  let document = maskRuns(text(value).replace(/[\s./-]/g, ''));
  // No letter exists in a CPF or in a CNPJ's check digits.
  document = document.length === 11 ? document.replaceAll('X', HIDDEN) : document.replace(/X(?=.?$)/, HIDDEN);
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

/** A bank's two codes with the missing one filled from Banco Central's list, when it is listed. */
export function withBothBankCodes(bank: Pick<ComparableIdentity, 'bankCode' | 'ispb'>): Pick<ComparableIdentity, 'bankCode' | 'ispb'> {
  return {
    bankCode: bank.bankCode ?? (bank.ispb === null ? null : bankCodeOfIspb(bank.ispb)),
    ispb: bank.ispb ?? (bank.bankCode === null ? null : ispbOfBankCode(bank.bankCode)),
  };
}

/**
 * The branch (agência), 4 positions, without its check digit. A check digit is
 * what follows a hyphen, a final X, or the fifth of five positions. Five that
 * start with a zero or a mask read two ways (`00019` is 0001 + 9 or 0019) and
 * are unreadable, except `0000n`: there is no branch 0000.
 */
export function normalizeBranch(value: Raw): string | null {
  const [main, checkDigit] = maskRuns(text(value).replace(/[\s.]/g, '')).split('-');
  if (!/^[0-9*]+X?$/.test(main!)) return null;
  const proven = checkDigit !== undefined || main!.endsWith('X');
  let branch = main!.replace(/X$/, '');
  const limit = proven ? 4 : 5;
  while (branch.length > limit && branch.startsWith('0')) branch = branch.slice(1);
  if (branch.length > limit) return null;
  if (branch.length === 5) {
    if (branch.startsWith('0000')) branch = branch.slice(1);
    else if (/^[1-9]/.test(branch)) branch = branch.slice(0, 4);
    else return null;
  }
  if (!hasVisible(branch) || allZeros(branch)) return null;
  return branch.padStart(4, '0');
}

/**
 * The account number. The hyphen stays before a check digit the source marked
 * (one position after a final hyphen, or a letter: BB uses X, Bradesco P). A
 * combined "bank/branch/account" is not split here: it is unreadable (null),
 * the caller passes the account part.
 */
export function normalizeAccountNumber(value: Raw): string | null {
  const raw = text(value).replace(/[\s.]/g, '');
  const maskedWithX = /X{2,}/.test(raw);
  const parts = /^(.+?)-?([XP])$/.exec(raw) ?? /^(.+)-([0-9*])$/.exec(raw);
  let body = maskRuns(parts ? parts[1]! : raw).replaceAll('-', '');
  let checkDigit = parts?.[2] ?? '';
  if (maskedWithX && checkDigit === 'X') {
    // XXXXX-X, XXXXX: the last X is part of the mask.
    checkDigit = raw.includes('-') ? HIDDEN : '';
    if (!checkDigit) body = maskRuns(raw);
  }
  if (!/^[0-9*]+$/.test(body)) return null;
  body = body.replace(/^0+(?=.)/, '');
  const digits = body + checkDigit;
  if (!hasVisible(digits) || allZeros(digits)) return null;
  return checkDigit ? `${body}-${checkDigit}` : body;
}

/** Longest name kept; a backup must be able to carry whatever a bank sends. */
export const MAX_HOLDER_NAME = 200;

/** A person's or company's name, spaces collapsed; the bank's casing is kept. */
export function normalizeHolderName(value: string | null | undefined): string | null {
  // The cut must not leave half of a two-unit character.
  return value?.replace(/\s+/g, ' ').trim().slice(0, MAX_HOLDER_NAME).replace(/[\uD800-\uDBFF]$/, '').trim() || null;
}

/**
 * `not_sent`: nothing was proven either way, because a side is absent, no
 * position is visible in both, or the two cannot be told apart (a check digit
 * that may be missing, a mask shorter than the number, a bank that is not in
 * the list). Never a conflict, never evidence.
 */
export type FieldComparison = 'match' | 'not_sent' | 'conflict';
/** `bank` is the bank code and the ISPB together: two names of one thing. */
export const COMPARED_FIELDS = ['document', 'bank', 'branch', 'accountNumber'] as const;
export type ComparedField = (typeof COMPARED_FIELDS)[number];

/** Account positions that must be visible in both for `full`: fewer when the bank matches too. */
const MIN_ACCOUNT_POSITIONS = 4;
const MIN_ACCOUNT_POSITIONS_SAME_BANK = 2;
/** For `partial`, where the document matches too: a statement file shows the last three (`*****417`). */
const MIN_ACCOUNT_POSITIONS_PARTIAL = 3;

/**
 * - `full`: branch and account number match, nothing conflicts, and enough of
 *   the account number is visible. Digital banks all use branch 0001, so two
 *   visible digits at an unknown bank are no evidence.
 * - `weak`: not full, but bank and document match and nothing conflicts.
 * - `partial`: the bank is not known, but document, branch and the few visible
 *   positions of the account number all match. The weakest: digital banks share
 *   branch 0001 and one person's accounts share the document.
 * - `none`: anything else.
 */
export type IdentityMatchKind = 'full' | 'weak' | 'partial' | 'none';
/** The kinds that are a match, strongest first. */
export const IDENTITY_MATCH_KINDS = ['full', 'weak', 'partial'] as const satisfies readonly IdentityMatchKind[];

export interface IdentityComparison {
  kind: IdentityMatchKind;
  fields: Record<ComparedField, FieldComparison>;
}

export interface PositionComparison {
  result: FieldComparison;
  /** Positions visible, and equal, in both. */
  seen: number;
}

const NOT_SENT: PositionComparison = { result: 'not_sent', seen: 0 };
const CONFLICT: PositionComparison = { result: 'conflict', seen: 0 };

/**
 * Position by position from the right. Positions one value has and the other
 * lacks must be zero or hidden: `*****417` agrees with `109417`. When the
 * shorter one starts with a mask, its star count may not be the real length, so
 * extra digits prove nothing instead of conflicting.
 */
function comparePositions(a: string | null, b: string | null): PositionComparison {
  if (a === null || b === null) return NOT_SENT;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  const extra = long.length - short.length;
  let seen = 0;
  for (let i = 0; i < short.length; i++) {
    const x = short[i];
    const y = long[extra + i];
    if (x === HIDDEN || y === HIDDEN) continue;
    if (x !== y) return CONFLICT;
    seen++;
  }
  if (/[^0*]/.test(long.slice(0, extra))) return short.startsWith(HIDDEN) ? NOT_SENT : CONFLICT;
  return seen > 0 ? { result: 'match', seen } : NOT_SENT;
}

/**
 * Account numbers. Where one side does not mark its check digit and the digits
 * conflict, it may have been left out (`10946` for `10946-6`): if it agrees
 * with the other side minus its last position, the answer is "cannot tell".
 */
export function compareAccountNumbers(a: string | null, b: string | null): PositionComparison {
  if (a === null || b === null) return NOT_SENT;
  const x = a.replace('-', '');
  const y = b.replace('-', '');
  const whole = comparePositions(x, y);
  if (whole.result !== 'conflict') return whole;
  const leftOut = (short: string, marked: boolean, full: string): boolean =>
    !marked && full.length > 1 && comparePositions(short, full.slice(0, -1)).result === 'match';
  return leftOut(x, a.includes('-'), y) || leftOut(y, b.includes('-'), x) ? NOT_SENT : CONFLICT;
}

type Bank = Pick<ComparableIdentity, 'bankCode' | 'ispb'>;

/** The side's own two codes name different banks (a corrected code next to a stale ISPB). */
function contradictsItself({ bankCode, ispb }: Bank): boolean {
  const listed = ispb === null ? null : bankCodeOfIspb(ispb);
  return bankCode !== null && listed !== null && listed !== bankCode;
}

/** Same code of the same kind first; across kinds only through the list, where an unlisted ISPB proves nothing. */
export function compareBanks(a: Bank, b: Bank): FieldComparison {
  if (contradictsItself(a) || contradictsItself(b)) return 'not_sent';
  const sameCode = a.bankCode === null || b.bankCode === null ? null : a.bankCode === b.bankCode;
  const sameIspb = a.ispb === null || b.ispb === null ? null : a.ispb === b.ispb;
  if (sameCode !== null && sameIspb !== null && sameCode !== sameIspb) return 'not_sent';
  let same = sameCode ?? sameIspb;
  if (same === null) {
    const x = withBothBankCodes(a).bankCode;
    const y = withBothBankCodes(b).bankCode;
    if (x === null || y === null) return 'not_sent';
    same = x === y;
  }
  return same ? 'match' : 'conflict';
}

type Document = Pick<ComparableIdentity, 'document' | 'documentType'>;

export function compareDocuments(a: Document, b: Document): PositionComparison {
  if (a.document === null || b.document === null) return NOT_SENT;
  // A person is not a company, whatever is hidden.
  if (a.documentType !== b.documentType) return CONFLICT;
  return comparePositions(a.document, b.document);
}

/**
 * Does the other party of a transaction look like this account? Both sides in
 * stored form (the normalizers above). Names are not compared: banks shorten
 * and spell them differently, so they are for the user to read. Says nothing
 * about other accounts that may fit too: that is the matcher's question.
 */
export function compareIdentity(party: ComparableIdentity, account: ComparableIdentity): IdentityComparison {
  const number = compareAccountNumbers(party.accountNumber, account.accountNumber);
  const fields: Record<ComparedField, FieldComparison> = {
    document: compareDocuments(party, account).result,
    bank: compareBanks(party, account),
    branch: comparePositions(party.branch, account.branch).result,
    accountNumber: number.result,
  };
  let kind: IdentityMatchKind = 'none';
  if (!Object.values(fields).includes('conflict')) {
    const needed = fields.bank === 'match' ? MIN_ACCOUNT_POSITIONS_SAME_BANK : MIN_ACCOUNT_POSITIONS;
    if (fields.branch === 'match' && fields.accountNumber === 'match' && number.seen >= needed) kind = 'full';
    else if (fields.bank === 'match' && fields.document === 'match') kind = 'weak';
    else if (
      fields.bank === 'not_sent' &&
      fields.document === 'match' &&
      fields.branch === 'match' &&
      fields.accountNumber === 'match' &&
      number.seen >= MIN_ACCOUNT_POSITIONS_PARTIAL
    )
      kind = 'partial';
  }
  return { kind, fields };
}
