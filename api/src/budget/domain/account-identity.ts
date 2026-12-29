/**
 * Account identity rules: what a user's edit writes, how a backup's identity is
 * read back, and the one place that hears about a changed identity.
 */
import { normalizeIspb, withBothBankCodes, type DocumentType } from '@shared/domain/bank-identity';
import { documentCheckDigitsFit, IDENTITY_FIELDS, readIdentityText, type IdentityField, type IdentitySource } from '@shared/domain/account-identity';
import type { Queryable } from '../../core/db';
import { HttpError } from '../../core/validate';
import { bumpRevisionNow, lockAccountIdentity, updateAccountIdentity, type AccountIdentityRow } from '../store/account-identity';

/** A user's edit, as typed: absent = untouched, null or blank = removed. */
export type IdentityEdit = Partial<Record<IdentityField, string | null>>;

/** The columns that hold each field's value (the source column is apart). */
const VALUE_COLUMNS = {
  document: ['document', 'document_type'],
  bank: ['bank_code', 'ispb'],
  branch: ['branch'],
  accountNumber: ['account_number'],
  holderName: ['holder_name'],
} as const satisfies Record<IdentityField, readonly (keyof AccountIdentityRow)[]>;

const documentType = (document: string | null): DocumentType | null =>
  document === null ? null : document.length === 11 ? 'cpf' : 'cnpj';

/** The columns of one field for a stored value and its source. */
function columnsOf(field: IdentityField, value: string | null, source: IdentitySource | null): Partial<AccountIdentityRow> {
  switch (field) {
    case 'document':
      return { document: value, document_type: documentType(value), document_source: source };
    case 'bank': {
      // Both codes of the chosen bank: the old bank's ISPB must not stay next to a new code.
      const { bankCode, ispb } = withBothBankCodes({ bankCode: value, ispb: null });
      return { bank_code: bankCode, ispb, bank_source: source };
    }
    case 'branch':
      return { branch: value, branch_source: source };
    case 'accountNumber':
      return { account_number: value, account_number_source: source };
    case 'holderName':
      return { holder_name: value, holder_name_source: source };
  }
}

/**
 * The hook of an identity change: the look-back over past transactions
 * (budget-lm1z) starts here, in the same transaction, after the write. It does
 * nothing yet. A user's edit calls it with the fields whose VALUE changed.
 * The bank's own fill (`saveBankAccountIdentity`, from the sync and the
 * backfill) does not call it yet; budget-lm1z decides that.
 * A restore and a fresh start never do: neither carries the other parties the
 * look-back compares with.
 */
export async function accountIdentityChanged(
  _db: Queryable,
  _change: { budgetId: string; accountId: string; fields: readonly IdentityField[] },
): Promise<void> {}

/** The column that says who gave each field. */
const SOURCE_COLUMNS = {
  document: 'document_source',
  bank: 'bank_source',
  branch: 'branch_source',
  accountNumber: 'account_number_source',
  holderName: 'holder_name_source',
} as const satisfies Record<IdentityField, keyof AccountIdentityRow>;

/** A caller that sends the whole identity back must not turn every field into the user's. */
function isStored(field: IdentityField, value: string | null, row: AccountIdentityRow): boolean {
  // A bank known only by its ISPB is there to be removed, though its code is null.
  if (field === 'bank' && value === null) return row.bank_code === null && row.ispb === null;
  return value === row[VALUE_COLUMNS[field][0]];
}

/**
 * Save a user's edit: every field whose value differs becomes the user's (sync
 * keeps off it), also when it is removed. A `useBank` field goes back to the
 * bank: the user's value is dropped and the next sync fills it. 400 when a
 * value cannot be read or a complete document's check digits are wrong; nothing
 * is written then. Returns the fields whose value changed.
 *
 * Locks: the identity row and never the account before it, the order of the
 * bank sync and of a relink. The caller sets a lock timeout.
 */
export async function saveIdentityByUser(
  client: Queryable,
  budgetId: string,
  accountId: string,
  edit: IdentityEdit,
  useBank: readonly IdentityField[] = [],
): Promise<IdentityField[]> {
  const typed = new Map<IdentityField, string | null>();
  for (const field of IDENTITY_FIELDS) {
    if (edit[field] === undefined) continue;
    if (useBank.includes(field)) throw new HttpError(400, `${field} is both set and handed back to the bank`, 'invalid_input');
    const value = readIdentityText(field, edit[field]);
    if (value === undefined) throw new HttpError(400, `cannot read the ${field} of the account identity`, 'account_identity_unreadable');
    typed.set(field, value);
  }
  if (typed.size === 0 && useBank.length === 0) return [];

  const before = await lockAccountIdentity(client, budgetId, accountId);
  const patch: Partial<AccountIdentityRow> = {};
  for (const [field, value] of typed) {
    if (isStored(field, value, before)) continue;
    if (field === 'document' && value !== null && !documentCheckDigitsFit(value)) {
      throw new HttpError(400, 'the check digits of the document are wrong', 'document_check_digits');
    }
    Object.assign(patch, columnsOf(field, value, 'user'));
  }
  for (const field of useBank) {
    if (before[SOURCE_COLUMNS[field]] === 'user') Object.assign(patch, columnsOf(field, null, null));
  }
  await updateAccountIdentity(client, accountId, patch);
  await bumpRevisionNow(client);

  const changed = (column: keyof AccountIdentityRow): boolean => patch[column] !== undefined && patch[column] !== before[column];
  const fields = IDENTITY_FIELDS.filter((field) => VALUE_COLUMNS[field].some(changed));
  if (fields.length > 0) await accountIdentityChanged(client, { budgetId, accountId, fields });
  return fields;
}

/** An identity as a backup carries it (the document type follows from the document). */
type BackupIdentity = Omit<AccountIdentityRow, 'document_type'>;

/**
 * A backup's identity, read through the normalizers again (the file may have
 * been edited). Undefined when a value cannot be read, or has no source.
 */
export function identityFromBackup(backup: BackupIdentity): AccountIdentityRow | undefined {
  const document = readIdentityText('document', backup.document);
  const bankCode = readIdentityText('bank', backup.bank_code);
  const ispb = backup.ispb === null ? null : (normalizeIspb(backup.ispb) ?? undefined);
  const branch = readIdentityText('branch', backup.branch);
  const accountNumber = readIdentityText('accountNumber', backup.account_number);
  const holderName = readIdentityText('holderName', backup.holder_name);
  if (document === undefined || bankCode === undefined || ispb === undefined) return undefined;
  if (branch === undefined || accountNumber === undefined || holderName === undefined) return undefined;

  // The table's rule: a value has a source, and only the user leaves a source without a value.
  const sourced = (value: string | null, source: IdentitySource | null): boolean => (value === null ? source !== 'bank' : source !== null);
  const ok =
    sourced(document, backup.document_source) &&
    sourced(bankCode ?? ispb, backup.bank_source) &&
    sourced(branch, backup.branch_source) &&
    sourced(accountNumber, backup.account_number_source) &&
    sourced(holderName, backup.holder_name_source);
  if (!ok) return undefined;

  return {
    ...backup,
    document,
    document_type: documentType(document),
    bank_code: bankCode,
    ispb,
    branch,
    account_number: accountNumber,
    holder_name: holderName,
  };
}
