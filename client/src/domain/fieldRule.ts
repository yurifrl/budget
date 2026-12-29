/**
 * Pure rules of the field-rule editor: the draft it edits, the sentence a rule reads as, and the conditions a set of
 * bank rows has in common. The draft is the rule's own condition text (`@shared/domain/field-rule`), so whoever holds a
 * rule holds the draft too; while a value is being typed it is simply not valid yet.
 */

import { labels } from '@shared/i18n';
import {
  fieldRuleText,
  normalizeRuleValue,
  parseFieldRule,
  punctuateDocument,
  ruleFields,
  type BankFields,
  type FieldConditions,
  type FieldRuleProblem,
  type RuleField,
} from '@shared/domain/field-rule';
import type { PayeeRuleMatchType } from '@shared/domain/payee-rule-match';

import { t } from './i18n';

export const FIELD_LABEL: Record<RuleField, string> = labels(t, {
  document: 'fieldRule.field.document',
  bank: 'fieldRule.field.bank',
  branch: 'fieldRule.field.branch',
  account_number: 'fieldRule.field.accountNumber',
  name: 'fieldRule.field.name',
  category: 'fieldRule.field.category',
  operation_type: 'fieldRule.field.operationType',
  payment_method: 'fieldRule.field.paymentMethod',
  merchant_document: 'fieldRule.field.merchantDocument',
  merchant_name: 'fieldRule.field.merchantName',
  direction: 'fieldRule.field.direction',
  source: 'fieldRule.field.source',
});

const CHOICE_LABEL = {
  direction: labels(t, { payer: 'fieldRule.direction.payer', receiver: 'fieldRule.direction.receiver' }),
  source: labels(t, { bank: 'fieldRule.source.bank', file: 'fieldRule.source.file' }),
};

/** The fixed answers of a field that has them, else null (the value is typed). */
export function fieldChoices(field: RuleField): [string, string][] | null {
  return field === 'direction' || field === 'source' ? Object.entries(CHOICE_LABEL[field]) : null;
}

/** An example of the field's value, for the empty input. */
export function fieldExample(field: RuleField): string {
  switch (field) {
    case 'document':
    case 'merchant_document':
      return t('fieldRule.example.document');
    case 'bank':
      return t('fieldRule.example.bank');
    case 'branch':
      return t('fieldRule.example.branch');
    case 'account_number':
      return t('fieldRule.example.accountNumber');
    default:
      return t('fieldRule.example.text');
  }
}

/** One line of the editor. */
export interface DraftCondition {
  field: RuleField;
  value: string;
}

const isField = (key: string): key is RuleField => (ruleFields as readonly string[]).includes(key);

/** The lines of a condition text; a text that is none (an empty new rule) gives one empty line. */
export function draftConditions(text: string): DraftCondition[] {
  let raw: unknown = null;
  try {
    raw = JSON.parse(text);
  } catch {
    // Not a field rule yet.
  }
  const lines =
    typeof raw === 'object' && raw !== null
      ? Object.entries(raw).flatMap(([field, value]) => (isField(field) && typeof value === 'string' ? [{ field, value }] : []))
      : [];
  return lines.length > 0 ? lines : [{ field: 'document', value: '' }];
}

export function draftText(lines: readonly DraftCondition[]): string {
  return JSON.stringify(Object.fromEntries(lines.map(({ field, value }) => [field, value])));
}

/** The fields a line can switch to: its own and the ones no other line has. */
export function freeFields(lines: readonly DraftCondition[], own?: RuleField): RuleField[] {
  return ruleFields.filter((field) => field === own || !lines.some((line) => line.field === field));
}

/** The line with another field. A typed value stays when the new field can have it. */
export function withField(line: DraftCondition, field: RuleField): DraftCondition {
  const choices = fieldChoices(field);
  if (choices) return { field, value: choices[0]![0] };
  return { field, value: !fieldChoices(line.field) && normalizeRuleValue(field, line.value) !== null ? line.value : '' };
}

/** Has every line a value? Until then the editor reports nothing wrong. */
export const isFilledIn = (text: string): boolean => draftConditions(text).every((line) => line.value.trim() !== '');

function problemText(problem: FieldRuleProblem): string {
  switch (problem.code) {
    case 'unreadable':
      return t('fieldRule.problem.unreadable');
    case 'empty':
      return t('fieldRule.problem.empty');
    case 'hidden':
      return t('fieldRule.problem.hidden');
    case 'value':
      switch (problem.field) {
        case 'document':
        case 'merchant_document':
          return t('fieldRule.problem.document');
        case 'bank':
          return t('fieldRule.problem.bank');
        case 'branch':
          return t('fieldRule.problem.branch');
        case 'account_number':
          return t('fieldRule.problem.account');
        default:
          return t('fieldRule.problem.text');
      }
  }
}

/** What is wrong with a condition text, ready to show, or null: it can be saved. */
export function fieldRuleProblem(text: string): string | null {
  const parsed = parseFieldRule(text);
  return parsed.ok ? null : problemText(parsed.problem);
}

function valueText(field: RuleField, value: string): string {
  if (field === 'document' || field === 'merchant_document') return punctuateDocument(value);
  return fieldChoices(field)?.find(([key]) => key === value)?.[1] ?? value;
}

const sentence = (conditions: FieldConditions): string =>
  ruleFields
    .flatMap((field) => {
      const value = conditions[field];
      return value === undefined ? [] : [t('fieldRule.part.value', { field: FIELD_LABEL[field], value: valueText(field, value) })];
    })
    .join(' · ');

/** A rule's condition for people: a field rule names its fields, any other rule is its own text. */
export function ruleConditionText(rule: { match_type: PayeeRuleMatchType; condition: string }): string {
  if (rule.match_type !== 'field') return rule.condition;
  const parsed = parseFieldRule(rule.condition);
  return parsed.ok ? sentence(parsed.conditions) : rule.condition;
}

/** A field of a bank row a rule can ask for, with the value as people read it. */
export interface KnownField extends DraftCondition {
  label: string;
  text: string;
}

const valueOf = (row: BankFields, field: RuleField): string | null => (field === 'bank' ? (row.bank_code ?? row.ispb) : row[field]);

/** The fields all these rows have with one and the same value. */
export function commonFields(rows: readonly (BankFields | null | undefined)[]): KnownField[] {
  const [first] = rows;
  if (!first) return [];
  return ruleFields.flatMap((field) => {
    const value = valueOf(first, field);
    if (value === null || !rows.every((row) => row && valueOf(row, field) === value)) return [];
    return [{ field, value, label: FIELD_LABEL[field], text: valueText(field, value) }];
  });
}

/** The condition text for one known field, or null when it cannot be a rule on its own. */
export function ruleOnField({ field, value }: DraftCondition): string | null {
  const parsed = parseFieldRule(draftText([{ field, value }]));
  return parsed.ok ? fieldRuleText(parsed.conditions) : null;
}
