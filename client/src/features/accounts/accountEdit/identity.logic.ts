/**
 * The bank-details section of the Edit Account modal: how saved values are
 * shown, how a typed one is read, and what Save sends. A draft is the text of a
 * field the person touched; an untouched field has none and follows the server.
 */
import type { ComboboxOption } from '@/ui/combobox';
import type { AccountIdentity, AccountIdentityEdit } from '@/budget/data/api';
import { documentCheckDigitsFit, IDENTITY_FIELDS, readIdentityText, type IdentityField } from '@shared/domain/account-identity';
import { BANKS, bankNameOfCode, COMMON_BANKS, type Bank } from '@shared/domain/bank-names';

import { t } from './i18n';

/** null: the field is handed back to the bank. */
export type IdentityDrafts = Partial<Record<IdentityField, string | null>>;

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
/** One letter fits hundreds of banks; past this many, typing more is faster than scrolling. */
const MAX_OPTIONS = 50;
/** An empty field offers the common banks; typing searches all of them, the common ones first. */
export function bankOptions(text: string): ComboboxOption[] {
  const query = text.trim().toLowerCase();
  if (!query) return COMMON_OPTIONS;
  return ALL_OPTIONS.filter((o) => o.label.toLowerCase().includes(query) || o.searchText?.toLowerCase().includes(query)).slice(0, MAX_OPTIONS);
}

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
} as const satisfies Record<IdentityField, Exclude<keyof AccountIdentityEdit, 'use_bank'>>;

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
  /** What Save sends: only the changed fields; null = removed, `use_bank` = handed back. */
  edit: AccountIdentityEdit;
}

export function identityForm(identity: AccountIdentity, drafts: IdentityDrafts): IdentityForm {
  const form: IdentityForm = { errors: {}, changed: [], edit: {} };
  for (const field of IDENTITY_FIELDS) {
    const draft = drafts[field];
    const saved = savedText(field, identity);
    if (draft === null) {
      form.changed.push(field);
      (form.edit.use_bank ??= []).push(WIRE_KEY[field]);
      continue;
    }
    if (draft === undefined || draft.trim() === saved) continue;
    const stored = readDraft(field, draft);
    if (stored === undefined) {
      form.errors[field] = errorText(field);
    } else if ((stored === null ? '' : DISPLAY[field](stored)) !== saved) {
      if (field === 'document' && stored !== null && !documentCheckDigitsFit(stored)) {
        form.errors.document = t('identity.checkDigitsError');
        continue;
      }
      form.changed.push(field);
      form.edit[WIRE_KEY[field]] = stored;
    }
  }
  return form;
}

const SOURCE_KEY = {
  holderName: 'holder_name_source',
  document: 'document_source',
  bank: 'bank_source',
  branch: 'branch_source',
  accountNumber: 'account_number_source',
} as const satisfies Record<IdentityField, keyof AccountIdentity>;

/** Does the draft say something else than what is saved, readable or not? */
function isEdited(field: IdentityField, identity: AccountIdentity, draft: string | null | undefined): boolean {
  if (draft === undefined || draft === null) return false;
  const { errors, changed } = identityForm(identity, { [field]: draft });
  return field in errors || changed.length > 0;
}

/**
 * The line under a field that says where its value came from. A hand-typed
 * value needs none on an account no bank fills. `linked`: the account has a
 * bank connection.
 */
export function sourceNote(field: IdentityField, identity: AccountIdentity, draft: string | null | undefined, linked: boolean): string | null {
  if (draft === null) return t('identity.releasing');
  const source = identity[SOURCE_KEY[field]];
  const edited = isEdited(field, identity, draft);
  if (source === 'bank') return edited ? t('identity.correcting') : t('identity.fromBank');
  if (source !== 'user' || edited || !(linked || filledByBank(identity))) return null;
  return savedText(field, identity) === '' ? t('identity.removed') : t('identity.fromYou');
}

/**
 * What "Use the bank's value" does for a field, null when it is not offered:
 * `undo` drops an unsaved correction, the bank's value is still stored;
 * `release` gives up the user's saved value, and the next sync fills the field.
 */
export function bankAction(field: IdentityField, identity: AccountIdentity, draft: string | null | undefined, linked: boolean): 'undo' | 'release' | null {
  const source = identity[SOURCE_KEY[field]];
  if (source === 'bank') return isEdited(field, identity, draft) ? 'undo' : null;
  return source === 'user' && linked && draft !== null ? 'release' : null;
}

/** Did a bank give any of the values? */
const filledByBank = (identity: AccountIdentity): boolean => IDENTITY_FIELDS.some((field) => identity[SOURCE_KEY[field]] === 'bank');
