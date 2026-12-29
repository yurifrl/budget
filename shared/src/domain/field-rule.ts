/**
 * Field rules: a payee renaming rule (`match_type: 'field'`) that names fields of
 * the bank data and the value each must have. Every condition must hold (AND);
 * a field appears at most once. The rule store keeps the conditions as one
 * canonical JSON text (`{"document":"54066665000127","direction":"payer"}`:
 * known fields only, fixed order, values in the stored form of
 * `./bank-identity`), so two spellings of one rule are the same rule.
 *
 * A row's side of the comparison is `BankFields`, read from the typed tables
 * (`transaction_other_parties`, `pluggy_transactions`), never from the JSON a
 * bank or a file sent.
 *
 * A condition holds only on proof (`match`): a field the bank did not send, or
 * two values that cannot be told apart (a check digit that may be missing),
 * never fire. Bank fields are compared as `compareIdentity` compares them, so
 * every position visible in both values must agree. When a position is hidden
 * in either value, enough others must be visible in both:
 *
 * - document: 6, what the usual mask `***.456.789-**` shows. `********844`
 *   (3 visible) fits one person in a thousand. Of a CNPJ only the first 8
 *   positions count: the branch part after them is 0001 for most companies.
 *   Fewer are enough only when the row carries the very same masked text and the
 *   rule also asks for the name, or for a branch and an account number (for a
 *   merchant's document: the merchant's name);
 * - account number: 4, as for a full identity match. 3 are enough only when the
 *   row carries the very same masked text (`*****417`) and the rule also asks
 *   for a branch or a document, and fewer only when it also asks for the name;
 * - branch: all 4; banks do not hide it.
 *
 * A rule whose values can never pass those limits is refused when it is saved
 * (`fieldRuleProblem`).
 */

import {
  HIDDEN,
  compareAccountNumbers,
  compareBanks,
  compareDocuments,
  normalizeAccountNumber,
  normalizeBankCode,
  normalizeBranch,
  normalizeDocument,
  normalizeHolderName,
  normalizeIspb,
  type DocumentType,
  type PartyDirection,
} from './bank-identity';

/** Every field a rule may ask for, in canonical order. */
export const ruleFields = [
  'document',
  'bank',
  'branch',
  'account_number',
  'name',
  'category',
  'operation_type',
  'payment_method',
  'merchant_document',
  'merchant_name',
  'direction',
  'source',
] as const;
export type RuleField = (typeof ruleFields)[number];

/** `payer`: the other party paid (money in). `receiver`: it was paid (money out). */
export const ruleDirections = ['payer', 'receiver'] as const satisfies readonly PartyDirection[];
/** Where the row came from: a connected bank, or an imported statement file. */
export const ruleSources = ['bank', 'file'] as const;
export type RuleSource = (typeof ruleSources)[number];

/** Fields that only narrow a rule: they say nothing about who or what, so a rule needs another one. */
const NARROWING: readonly RuleField[] = ['direction', 'source'];

export type FieldConditions = Partial<Record<RuleField, string>>;

/** The longest stored condition text of a field rule. */
export const MAX_FIELD_RULE_LENGTH = 500;
const MAX_VALUE_LENGTH = 200;

const MIN_DOCUMENT_POSITIONS = 6;
const MIN_ACCOUNT_POSITIONS = 4;
const MIN_ACCOUNT_POSITIONS_SAME_MASK = 3;

/** What a rule may ask about one row, from the typed tables; null = not sent. The names are the wire and SQL names. */
export interface BankFields {
  source: RuleSource | null;
  direction: PartyDirection | null;
  name: string | null;
  document: string | null;
  document_type: DocumentType | null;
  bank_code: string | null;
  ispb: string | null;
  branch: string | null;
  account_number: string | null;
  category: string | null;
  operation_type: string | null;
  payment_method: string | null;
  merchant_document: string | null;
  merchant_name: string | null;
  /** The document on our own side of the payment. No rule asks for it: it says which documents are the person's own. */
  own_document: string | null;
}

/** Our own side of a payment in the same fields; `direction`: the role we have in it. */
export type OwnSide = Pick<BankFields, 'direction' | 'name' | 'document' | 'document_type' | 'bank_code' | 'ispb' | 'branch' | 'account_number'>;

export const NO_BANK_FIELDS: BankFields = {
  source: null,
  direction: null,
  name: null,
  document: null,
  document_type: null,
  bank_code: null,
  ispb: null,
  branch: null,
  account_number: null,
  category: null,
  operation_type: null,
  payment_method: null,
  merchant_document: null,
  merchant_name: null,
  own_document: null,
};

const visible = (value: string): number => value.replace(/[*-]/g, '').length;
const hidden = (value: string): boolean => value.includes(HIDDEN);
const sameText = (a: string | null, b: string): boolean => a !== null && fold(a) === fold(b);
const fold = (value: string): string => value.replace(/\s+/g, ' ').trim().toLowerCase();

const documentOf = (value: string | null) => normalizeDocument(value) ?? { document: null, documentType: null };
const bankOf = (value: string) => ({
  bankCode: normalizeBankCode(value),
  ispb: normalizeBankCode(value) === null && /^\s*\d{8}\s*$/.test(value) ? normalizeIspb(value) : null,
});

/** The stored form of one typed value, or null when it cannot be read as that field. */
export function normalizeRuleValue(field: RuleField, raw: string): string | null {
  switch (field) {
    case 'document':
    case 'merchant_document':
      return normalizeDocument(raw)?.document ?? null;
    case 'bank': {
      const bank = bankOf(raw);
      return bank.bankCode ?? bank.ispb;
    }
    case 'branch':
      return normalizeBranch(raw);
    case 'account_number':
      return normalizeAccountNumber(raw);
    case 'direction':
      return (ruleDirections as readonly string[]).includes(raw) ? raw : null;
    case 'source':
      return (ruleSources as readonly string[]).includes(raw) ? raw : null;
    default:
      return raw.length > MAX_VALUE_LENGTH ? null : normalizeHolderName(raw);
  }
}

export type FieldRuleProblem =
  /** Not a set of known fields with text values. */
  | { code: 'unreadable' }
  /** No condition, or only ones that narrow. */
  | { code: 'empty' }
  /** The value is not one the field can have. */
  | { code: 'value'; field: RuleField }
  /** Too many positions are hidden for the rule ever to fire. */
  | { code: 'hidden'; field: RuleField };

/** The positions of a document that tell one holder from another: a CNPJ's branch part and check digits do not. */
const identifying = (document: string): string => (document.length === 14 ? document.slice(0, 8) : document);
const enoughDocument = (value: string): boolean => !hidden(value) || visible(identifying(value)) >= MIN_DOCUMENT_POSITIONS;

/** Does the rule ask for something else that makes a document with few visible digits enough? */
function backsDocument(rule: FieldConditions, field: 'document' | 'merchant_document'): boolean {
  if (field === 'merchant_document') return rule.merchant_name !== undefined;
  return rule.name !== undefined || (rule.branch !== undefined && rule.account_number !== undefined);
}

/** Account positions that are enough when rule and row carry the very same masked text. */
function sameMaskPositions(rule: FieldConditions): number {
  if (rule.name !== undefined) return 1;
  return rule.branch !== undefined || rule.document !== undefined ? MIN_ACCOUNT_POSITIONS_SAME_MASK : MIN_ACCOUNT_POSITIONS;
}

function hiddenField(rule: FieldConditions): RuleField | null {
  for (const field of ['document', 'merchant_document'] as const) {
    const value = rule[field];
    if (value !== undefined && !enoughDocument(value) && !backsDocument(rule, field)) return field;
  }
  if (rule.branch !== undefined && hidden(rule.branch)) return 'branch';
  const account = rule.account_number;
  if (account !== undefined && hidden(account)) {
    if (visible(account) < Math.min(MIN_ACCOUNT_POSITIONS, sameMaskPositions(rule))) return 'account_number';
  }
  return null;
}

/** Conditions as a person or an old rule wrote them, in stored form, or what is wrong with them. */
export function readConditions(raw: FieldConditions): { ok: true; conditions: FieldConditions } | { ok: false; problem: FieldRuleProblem } {
  const conditions: FieldConditions = {};
  for (const field of ruleFields) {
    const value = raw[field];
    if (value === undefined) continue;
    const stored = normalizeRuleValue(field, value);
    if (stored === null) return { ok: false, problem: { code: 'value', field } };
    conditions[field] = stored;
  }
  if (!ruleFields.some((field) => conditions[field] !== undefined && !NARROWING.includes(field))) return { ok: false, problem: { code: 'empty' } };
  const field = hiddenField(conditions);
  return field ? { ok: false, problem: { code: 'hidden', field } } : { ok: true, conditions };
}

/** The canonical condition text. Keys follow `ruleFields`, which is the order `readConditions` builds them in. */
export function fieldRuleText(conditions: FieldConditions): string {
  return JSON.stringify(Object.fromEntries(ruleFields.flatMap((field) => (conditions[field] === undefined ? [] : [[field, conditions[field]]]))));
}

/** The conditions a rule's condition text says. */
export function parseFieldRule(text: string): { ok: true; conditions: FieldConditions } | { ok: false; problem: FieldRuleProblem } {
  const unreadable = { ok: false, problem: { code: 'unreadable' } } as const;
  if (text.length > MAX_FIELD_RULE_LENGTH) return unreadable;
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return unreadable;
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return unreadable;
  const known = Object.entries(raw).every(([field, value]) => (ruleFields as readonly string[]).includes(field) && typeof value === 'string');
  return known ? readConditions(raw as FieldConditions) : unreadable;
}

function documentHolds(rule: FieldConditions, field: 'document' | 'merchant_document', value: string, fact: string | null): boolean {
  const asked = documentOf(value);
  const found = documentOf(fact);
  if (compareDocuments(asked, found).result !== 'match') return false;
  const [a, b] = [identifying(asked.document!), identifying(found.document!)];
  if (!hidden(asked.document!) && !hidden(found.document!)) return true;
  const seen = [...a].filter((position, i) => position !== HIDDEN && b[i] !== HIDDEN).length;
  return seen >= MIN_DOCUMENT_POSITIONS || (asked.document === found.document && backsDocument(rule, field));
}

function accountHolds(rule: FieldConditions, value: string, fact: string | null): boolean {
  const { result, seen } = compareAccountNumbers(value, fact);
  if (result !== 'match') return false;
  if (!hidden(value) && !hidden(fact!)) return true;
  if (seen >= MIN_ACCOUNT_POSITIONS) return true;
  return value === fact && seen >= sameMaskPositions(rule);
}

function holds(rule: FieldConditions, field: RuleField, value: string, row: BankFields): boolean {
  switch (field) {
    case 'document':
    case 'merchant_document':
      return documentHolds(rule, field, value, row[field]);
    case 'bank':
      return compareBanks(bankOf(value), { bankCode: row.bank_code, ispb: row.ispb }) === 'match';
    case 'branch':
      return value === row.branch;
    case 'account_number':
      return accountHolds(rule, value, row.account_number);
    case 'direction':
    case 'source':
      return value === row[field];
    default:
      return sameText(row[field], value);
  }
}

/** Does every condition hold for this row? */
export function fieldRuleHolds(conditions: FieldConditions, row: BankFields | null): boolean {
  if (row === null) return false;
  const asked = ruleFields.filter((field) => conditions[field] !== undefined);
  return asked.length > 0 && asked.every((field) => holds(conditions, field, conditions[field]!, row));
}

/** Fields that name one party. A name can be shared, and a bank, a branch or a kind of payment always is. */
const ONE_PARTY: readonly RuleField[] = ['document', 'account_number', 'merchant_document'];

/** How narrow a rule is, for ties: names one party, then conditions that identify, then all of them, then visible characters. */
export function fieldRuleSpecificity(conditions: FieldConditions): [party: number, identifying: number, all: number, length: number] {
  const asked = ruleFields.filter((field) => conditions[field] !== undefined);
  const telling = asked.filter((field) => !NARROWING.includes(field));
  return [
    asked.some((field) => ONE_PARTY.includes(field)) ? 1 : 0,
    telling.length,
    asked.length,
    telling.reduce((sum, field) => sum + visible(conditions[field]!), 0),
  ];
}

/** A CPF or CNPJ in stored form with its punctuation, for people. */
export function punctuateDocument(value: string): string {
  if (value.length === 11) return value.replace(/^(.{3})(.{3})(.{3})(.{2})$/, '$1.$2.$3-$4');
  if (value.length === 14) return value.replace(/^(.{2})(.{3})(.{3})(.{4})(.{2})$/, '$1.$2.$3/$4-$5');
  return value;
}
