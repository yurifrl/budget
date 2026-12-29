/**
 * The bank-details section of the Edit Account modal: how saved values are
 * shown, how a typed one is read, and what Save sends. A draft is the text of a
 * field the person touched; an untouched field has none and follows the server.
 */
import type { ComboboxOption } from '@/ui/combobox';
import type { AccountIdentity, AccountIdentityEdit } from '@/budget/data/api';
import { IDENTITY_FIELDS, readIdentityText, type IdentityField } from '@shared/domain/account-identity';
import { BANKS, bankNameOfCode, COMMON_BANKS, type Bank } from '@shared/domain/bank-names';

import { t } from './i18n';

export type IdentityDrafts = Partial<Record<IdentityField, string>>;

/** "341 · Itaú"; an unlisted code stands alone. */
export function bankLabel(code: string): string {
  const name = bankNameOfCode(code);
  return name === null ? code : `${code} · ${name}`;
}

/** Bank choices: name first (people know it), code below. Search ignores accents. */
const bankOption = ({ code, name }: Bank): ComboboxOption => ({
  key: code,
  label: name,
  sub: code,
  searchText: `${code} ${name} ${bankLabel(code)}`.normalize('NFD').replace(/\p{Diacritic}/gu, '') + ` ${bankLabel(code)}`,
});
const COMMON_OPTIONS = COMMON_BANKS.map(bankOption);
const ALL_OPTIONS = BANKS.map(bankOption);
/** An empty field offers the common banks; typing searches all of them. */
export const bankOptions = (text: string): ComboboxOption[] => (text.trim() ? ALL_OPTIONS : COMMON_OPTIONS);

/** 000.000.000-00 or 00.000.000/0000-00, hidden positions as '*'. */
function documentText(document: string): string {
  const p = (from: number, to?: number) => document.slice(from, to);
  return document.length === 11
    ? `${p(0, 3)}.${p(3, 6)}.${p(6, 9)}-${p(9)}`
    : `${p(0, 2)}.${p(2, 5)}.${p(5, 8)}/${p(8, 12)}-${p(12)}`;
}

const DISPLAY: Record<IdentityField, (stored: string) => string> = {
  holderName: (name) => name,
  document: documentText,
  bank: bankLabel,
  branch: (branch) => branch,
  accountNumber: (number) => number,
};

/** What the server has for a field, as shown in its input ('' = nothing). */
export function savedText(field: IdentityField, identity: AccountIdentity): string {
  if (field === 'bank' && identity.bank_code === null) return identity.ispb === null ? '' : t('identity.ispb', { ispb: identity.ispb });
  const stored = { holderName: identity.holder_name, document: identity.document, bank: identity.bank_code, branch: identity.branch, accountNumber: identity.account_number }[field];
  return stored === null ? '' : DISPLAY[field](stored);
}

/** Stored form of a typed text (see `readIdentityText`); a bank picked from the list reads as its code. */
function readDraft(field: IdentityField, text: string): string | null | undefined {
  const code = field === 'bank' ? text.trim().slice(0, 3) : '';
  return readIdentityText(field, code && text.trim() === bankLabel(code) ? code : text);
}

/** On leaving a field: the typed text as it will be saved, or as typed when it cannot be read. */
export function settledDraft(field: IdentityField, text: string): string {
  const stored = readDraft(field, text);
  return stored === undefined ? text : stored === null ? '' : DISPLAY[field](stored);
}

const WIRE_KEY = {
  holderName: 'holder_name',
  document: 'document',
  bank: 'bank_code',
  branch: 'branch',
  accountNumber: 'account_number',
} as const satisfies Record<IdentityField, keyof AccountIdentityEdit>;

function errorText(field: IdentityField): string {
  switch (field) {
    case 'document':
      return t('identity.documentError');
    case 'bank':
      return t('identity.bankError');
    case 'branch':
      return t('identity.branchError');
    default:
      return t('identity.accountNumberError');
  }
}

export interface IdentityForm {
  /** The message of each field whose draft cannot be read. */
  errors: Partial<Record<IdentityField, string>>;
  /** Fields whose draft differs from what is saved. */
  changed: IdentityField[];
  /** What Save sends: only the changed fields, null = removed. */
  edit: AccountIdentityEdit;
}

export function identityForm(identity: AccountIdentity, drafts: IdentityDrafts): IdentityForm {
  const form: IdentityForm = { errors: {}, changed: [], edit: {} };
  for (const field of IDENTITY_FIELDS) {
    const draft = drafts[field];
    const saved = savedText(field, identity);
    if (draft === undefined || draft.trim() === saved) continue;
    const stored = readDraft(field, draft);
    if (stored === undefined) {
      form.errors[field] = errorText(field);
    } else if ((stored === null ? '' : DISPLAY[field](stored)) !== saved) {
      form.changed.push(field);
      form.edit[WIRE_KEY[field]] = stored;
    }
  }
  return form;
}

/**
 * The line under a field that says where its value came from. A hand-typed
 * value needs none on an account no bank ever filled.
 */
export function sourceNote(field: IdentityField, identity: AccountIdentity, changed: boolean): string | null {
  const source = {
    holderName: identity.holder_name_source,
    document: identity.document_source,
    bank: identity.bank_source,
    branch: identity.branch_source,
    accountNumber: identity.account_number_source,
  }[field];
  if (source === 'bank') return changed ? t('identity.correcting') : t('identity.fromBank');
  if (source === 'user' && !changed && filledByBank(identity)) return t('identity.fromYou');
  return null;
}

/** Did a bank give any of the values? */
const filledByBank = (identity: AccountIdentity): boolean =>
  [identity.holder_name_source, identity.document_source, identity.bank_source, identity.branch_source, identity.account_number_source].includes('bank');
