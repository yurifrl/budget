/**
 * Which payee rule decides an imported row: text rules (the renaming rules of
 * `./payees`), field rules, which ask about the row's bank data
 * (`./field-rule`), and what is left of the rules before them.
 *
 * Highest weight wins. Within a weight, most specific first:
 * 1. `field` rules that hold for the row's bank fields (none: the row has no bank
 *    data, or the condition does not parse). Ties: a rule that names one party
 *    (document, account number, merchant document) before one on what many
 *    payments share, then more identifying conditions, then more conditions,
 *    then the longest values;
 * 2. text rules, decided by `findRenameRule`: `is`, then `starts_with` /
 *    `ends_with`, then `contains`, matched case-insensitively on the text as
 *    handed in (callers trim it, as for every text rule). Ties: the longest
 *    condition.
 * Last, the oldest rule (`created_at` when given; a rule without one counts as
 * newest; otherwise the order given, so callers list the oldest rule first, as
 * for `findRenameRule`).
 *
 * A `metadata` rule asked about the bank's JSON, which is not stored any more: it holds for no row, and no new rule is one
 * (`./metadata-rule-conversion`).
 */

import { fieldRuleHolds, fieldRuleSpecificity, fieldRuleText, parseFieldRule, type BankFields, type FieldConditions } from './field-rule';
import { matchRule, specificity, normalizeRuleText, ruleMatchTypes, type RuleMatchType } from './payees';

/** Every match type a payee rule can have: the text ones, `field`, and the old `metadata`, which no new rule gets. */
export type PayeeRuleMatchType = RuleMatchType | 'field' | 'metadata';
export const payeeRuleMatchTypes: readonly PayeeRuleMatchType[] = [...ruleMatchTypes, 'field', 'metadata'];

/** The longest pattern of a TEXT rule. */
export const MAX_TEXT_RULE_LENGTH = 200;

export interface PayeeRule {
  weight?: number;
  match_type: PayeeRuleMatchType;
  /** The text pattern, or the canonical conditions of a `field` rule (`fieldRuleText`). */
  condition: string;
  /** ISO timestamp; the tie-break between equally specific rules (absent: the order given). */
  created_at?: string;
}

const isText = (type: PayeeRuleMatchType): type is RuleMatchType => type !== 'field' && type !== 'metadata';

/** What a category suggestion was asked for, whatever the payee is called: its rules in order and the names it is limited to. */
export function suggestionScope({ rules, payee_names }: { rules: PayeeRule[]; payee_names?: string[] }) {
  return JSON.stringify([rules.map((r) => [r.match_type, r.condition.trim(), r.weight ?? 0]), payee_names]);
}

/** Two rules with one key are the same rule: text ignores case, a field rule its spelling, an old expression nothing. */
export function payeeRuleKey(rule: Pick<PayeeRule, 'match_type' | 'condition'>) {
  const condition = rule.condition.trim();
  if (isText(rule.match_type)) return rule.match_type + ':' + normalizeRuleText(condition);
  const conditions = rule.match_type === 'field' ? compiled(condition) : null;
  return rule.match_type + ':' + (conditions ? fieldRuleText(conditions).toLowerCase() : condition);
}

export interface PayeeRuleRow {
  /** The statement or bank text that text rules match. */
  text: string;
  /** What the bank or the file said about the row, from the typed tables; null when nothing is known. */
  bank_fields: BankFields | null;
}

/** What is known about a row besides its text. */
export type PayeeRuleFacts = Omit<PayeeRuleRow, 'text'>;

function age(rule: PayeeRule): number {
  const at = rule.created_at === undefined ? Number.NaN : Date.parse(rule.created_at);
  return Number.isNaN(at) ? Number.POSITIVE_INFINITY : at;
}

/** Stable sort keeps the store's creation sequence when timestamps tie. */
export function comparePayeeRules(a: PayeeRule, b: PayeeRule): number {
  const rank = (r: PayeeRule) => (isText(r.match_type) ? specificity(r.match_type) : -1);
  const size = (r: PayeeRule): readonly number[] => {
    if (isText(r.match_type)) return [normalizeRuleText(r.condition).length, 0, 0, 0];
    const conditions = r.match_type === 'field' ? compiled(r.condition) : null;
    if (conditions) return fieldRuleSpecificity(conditions);
    return [0, Number.MAX_SAFE_INTEGER, 0, r.condition.length];
  };
  const [x, y] = [size(a), size(b)];
  return (b.weight ?? 0) - (a.weight ?? 0) || rank(a) - rank(b) || y[0]! - x[0]! || y[1]! - x[1]! || y[2]! - x[2]! || y[3]! - x[3]! || age(a) - age(b);
}

const PARSE_CACHE_LIMIT = 256;
/** Conditions as parsed (null: they do not parse), cached: a sync judges every row against the same few rules. */
const parsed = new Map<string, FieldConditions | null>();
function compiled(condition: string): FieldConditions | null {
  let conditions = parsed.get(condition);
  if (conditions === undefined) {
    const result = parseFieldRule(condition);
    conditions = result.ok ? result.conditions : null;
    if (parsed.size >= PARSE_CACHE_LIMIT) parsed.clear();
    parsed.set(condition, conditions);
  }
  return conditions;
}

export function payeeRuleHolds(rule: PayeeRule, row: PayeeRuleRow): boolean {
  if (isText(rule.match_type)) return matchRule({ condition: rule.condition, match_type: rule.match_type, replacement: '' }, row.text);
  const conditions = rule.match_type === 'field' ? compiled(rule.condition) : null;
  return conditions !== null && fieldRuleHolds(conditions, row.bank_fields);
}

/** The rules in the order they win a row they all hold for. */
export const inWinningOrder = <R extends PayeeRule>(rules: readonly R[]): R[] => [...rules].sort(comparePayeeRules);

/** Sorts once for a batch; a lookup stops at the first rule that holds. */
export function payeeMatcher<R extends PayeeRule>(rules: readonly R[]) {
  const ordered = inWinningOrder(rules);
  return (row: PayeeRuleRow): R | null => ordered.find((rule) => payeeRuleHolds(rule, row)) ?? null;
}

export function pickRule<R extends PayeeRule>(rules: readonly R[], row: PayeeRuleRow): R | null {
  return payeeMatcher(rules)(row);
}
