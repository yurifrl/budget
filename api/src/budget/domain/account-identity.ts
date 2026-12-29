/**
 * Account identity rules: what a user's edit writes, how a backup's identity is
 * read back, and the one place that hears about a changed identity.
 */
import { normalizeIspb, withBothBankCodes, type DocumentType } from '@shared/domain/bank-identity';
import { readIdentityText, type IdentityField, type IdentitySource } from '@shared/domain/account-identity';
import type { Queryable } from '../../core/db';
import { HttpError } from '../../core/validate';
import { lockAccountIdentity, updateAccountIdentity, type AccountIdentityRow } from '../store/account-identity';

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

/**
 * Save a user's edit: every field sent becomes the user's (sync keeps off it),
 * also when it is removed or repeats what the bank said. 400 when a value
 * cannot be read; nothing is written then. Returns the fields whose value changed.
 */
export async function saveIdentityByUser(client: Queryable, budgetId: string, accountId: string, edit: IdentityEdit): Promise<IdentityField[]> {
  const patch: Partial<AccountIdentityRow> = {};
  const sent = (Object.keys(VALUE_COLUMNS) as IdentityField[]).filter((field) => edit[field] !== undefined);
  if (sent.length === 0) return [];
  for (const field of sent) {
    const value = readIdentityText(field, edit[field]!);
    if (value === undefined) throw new HttpError(400, `cannot read the ${field} of the account identity`, 'account_identity_unreadable');
    Object.assign(patch, columnsOf(field, value, 'user'));
  }

  const before = await lockAccountIdentity(client, budgetId, accountId);
  const differs = (column: keyof AccountIdentityRow): boolean => patch[column] !== before[column];
  if (!(Object.keys(patch) as (keyof AccountIdentityRow)[]).some(differs)) return [];
  await updateAccountIdentity(client, accountId, patch);

  const fields = sent.filter((field) => VALUE_COLUMNS[field].some(differs));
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
