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
 * A `metadata` rule is an old jq expression (`./metadata-match`) that was not
 * converted into a field rule (`./metadata-rule-conversion`). It works as it
 * always did, on the row's stored JSON, until that JSON is deleted
 * (budget-wsl8); nothing else here reads the JSON. Where one holds, the rules
 * on the bank data of that weight are ordered as they were before field rules:
 * the longest expression, then the oldest. A converted rule counts by the
 * expression it came from (`old_condition`); a field rule that never was one
 * comes first, so a rule written to replace an old one takes its rows.
 */

import { fieldRuleHolds, fieldRuleSpecificity, fieldRuleText, parseFieldRule, type FieldConditions, type BankFields } from './field-rule';
import { evaluateMatch, parseMatchExpression, type MatchExpr } from './metadata-match';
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
  /** The expression a `field` rule was converted from, for its place among `metadata` rules. */
  old_condition?: string | null;
}

const isText = (type: PayeeRuleMatchType): type is RuleMatchType => type !== 'field' && type !== 'metadata';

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
  /** The JSON the bank or the file sent, for `metadata` rules only; null when there is none. */
  metadata: unknown;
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
    return conditions ? fieldRuleSpecificity(conditions) : [0, 0, 0, r.condition.length];
  };
  const [x, y] = [size(a), size(b)];
  return (b.weight ?? 0) - (a.weight ?? 0) || rank(a) - rank(b) || y[0]! - x[0]! || y[1]! - x[1]! || y[2]! - x[2]! || y[3]! - x[3]! || age(a) - age(b);
}

const PARSE_CACHE_LIMIT = 256;
/** `parse` (null: it does not parse), cached: a sync judges every row against the same few rules. */
function cached<T>(parse: (condition: string) => T | null): (condition: string) => T | null {
  const parsed = new Map<string, T | null>();
  return (condition) => {
    let result = parsed.get(condition);
    if (result === undefined) {
      result = parse(condition);
      if (parsed.size >= PARSE_CACHE_LIMIT) parsed.clear();
      parsed.set(condition, result);
    }
    return result;
  };
}
const compiled = cached<FieldConditions>((condition) => {
  const result = parseFieldRule(condition);
  return result.ok ? result.conditions : null;
});
const compiledExpression = cached<MatchExpr>((condition) => {
  const result = parseMatchExpression(condition);
  return result.ok ? result.expr : null;
});

export function payeeRuleHolds(rule: PayeeRule, row: PayeeRuleRow): boolean {
  if (rule.match_type === 'metadata') {
    const expr = row.metadata == null ? null : compiledExpression(rule.condition);
    return expr !== null && evaluateMatch(expr, row.metadata);
  }
  if (rule.match_type !== 'field') return matchRule({ condition: rule.condition, match_type: rule.match_type, replacement: '' }, row.text);
  const conditions = compiled(rule.condition);
  return conditions !== null && fieldRuleHolds(conditions, row.bank_fields);
}

/** The order from before field rules: the longest expression, then the oldest; a rule that never was one comes first. */
function compareExpressions(a: PayeeRule, b: PayeeRule): number {
  const expression = (r: PayeeRule) => (r.match_type === 'metadata' ? r.condition : (r.old_condition ?? null));
  const [x, y] = [expression(a), expression(b)];
  if (x === null || y === null) return x === y ? comparePayeeRules(a, b) : x === null ? -1 : 1;
  return y.length - x.length || age(a) - age(b);
}

/** The one of these rules, all of which hold for a row, that decides it. */
export function winningRule<R extends PayeeRule>(holding: readonly R[]): R | null {
  const [first] = [...holding].sort(comparePayeeRules);
  if (!first || isText(first.match_type)) return first ?? null;
  // Per row, not one fixed order: only where an old expression holds does the old order count.
  const onBankData = holding.filter((rule) => !isText(rule.match_type) && (rule.weight ?? 0) === (first.weight ?? 0));
  return onBankData.some((rule) => rule.match_type === 'metadata') ? onBankData.sort(compareExpressions)[0]! : first;
}

/** Sort once for a batch. Individual lookups stop at the first match, unless there are old expressions. */
export function payeeMatcher<R extends PayeeRule>(rules: readonly R[]) {
  const ordered = [...rules].sort(comparePayeeRules);
  const hasOld = ordered.some((rule) => rule.match_type === 'metadata');
  return (row: PayeeRuleRow): R | null =>
    hasOld ? winningRule(rules.filter((rule) => payeeRuleHolds(rule, row))) : (ordered.find((rule) => payeeRuleHolds(rule, row)) ?? null);
}

export function pickRule<R extends PayeeRule>(rules: readonly R[], row: PayeeRuleRow): R | null {
  return payeeMatcher(rules)(row);
}
