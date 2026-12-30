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
 * converted into a field rule (`./metadata-rule-conversion`). Until the stored
 * JSON is deleted (budget-wsl8), it and a converted rule (`old_condition`) hold
 * for exactly the rows whose JSON the expression holds for. After that the same
 * expression is asked of the typed columns (`typedRuleHolds`, `./typed-expression`);
 * until then the two are compared on every row (api: `budget/domain/rule-shadow.ts`).
 * Only a rule that never was an expression is judged by its fields. What tells the
 * two kinds apart is `old_condition`, stored next to the rule.
 *
 * Rules that come from an old expression, converted or not, keep the order they
 * always had among themselves: the longest expression (`old_condition` of a
 * converted one), then the oldest. The first of them then meets the first of the
 * rules that never were one, in the order above. So a new rule never changes
 * which of the others wins. An unconverted expression counts there as the field
 * rule it would be, or, when it is none, as less than a rule that names one
 * party and more than any other.
 */

import { fieldRuleHolds, fieldRuleSpecificity, fieldRuleText, parseFieldRule, type BankFields, type FieldConditions } from './field-rule';
import { evaluateMatch, parseMatchExpression, type MatchExpr } from './metadata-match';
import { convertMetadataCondition } from './metadata-rule-conversion';
import { matchRule, specificity, normalizeRuleText, ruleMatchTypes, type RuleMatchType } from './payees';
import { typedExpression, typedExpressionHolds, type KeptRecord } from './typed-expression';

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
  /** The expression a `field` rule was converted from, or written as by an old app. */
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
  /** The JSON the bank or the file sent, for rules that are or were an expression; null when there is none. */
  metadata: unknown;
  /** What the typed tables keep of that JSON, for the same rules once it is deleted (`typedRuleHolds`). */
  kept: KeptRecord | null;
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
    return (r.match_type === 'metadata' && expressionSpecificity(r.condition)) || [0, Number.MAX_SAFE_INTEGER, 0, r.condition.length];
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

const compiledTyped = cached<MatchExpr>((condition) => {
  const result = typedExpression(condition);
  return result.ok ? result.expr : null;
});

const expressionSpecificity = cached((condition) => {
  const converted = convertMetadataCondition(condition);
  return converted.ok ? fieldRuleSpecificity(converted.conditions) : null;
});

/** The expression a rule is or was; null for one that never was an expression. */
export const expressionOf = (rule: Pick<PayeeRule, 'match_type' | 'condition' | 'old_condition'>): string | null => (rule.match_type === 'metadata' ? rule.condition : (rule.old_condition ?? null));

/** Whether a rule holds for a row: this one while the JSON is stored, `typedRuleHolds` after it. */
export type RuleJudge = (rule: PayeeRule, row: PayeeRuleRow) => boolean;

const textHolds = (rule: PayeeRule, type: RuleMatchType, row: PayeeRuleRow): boolean => matchRule({ condition: rule.condition, match_type: type, replacement: '' }, row.text);
function fieldsHold(rule: PayeeRule, row: PayeeRuleRow): boolean {
  const conditions = compiled(rule.condition);
  return conditions !== null && fieldRuleHolds(conditions, row.bank_fields);
}

export function payeeRuleHolds(rule: PayeeRule, row: PayeeRuleRow): boolean {
  if (isText(rule.match_type)) return textHolds(rule, rule.match_type, row);
  const expression = expressionOf(rule);
  if (expression === null) return fieldsHold(rule, row);
  const expr = row.metadata == null ? null : compiledExpression(expression);
  return expr !== null && evaluateMatch(expr, row.metadata);
}

/**
 * The same without the JSON. A rule that is or was an expression is still judged by it, over the typed columns, and not by its
 * fields: those match more loosely (hidden digits, check digits, case), as is right for a rule a person wrote in that form.
 * An expression the columns cannot answer holds for no row.
 */
export function typedRuleHolds(rule: PayeeRule, row: PayeeRuleRow): boolean {
  if (isText(rule.match_type)) return textHolds(rule, rule.match_type, row);
  const expression = expressionOf(rule);
  if (expression === null) return fieldsHold(rule, row);
  const expr = compiledTyped(expression);
  return expr !== null && typedExpressionHolds(expr, row.kept);
}

/** The one of these rules, all of which hold for a row, that decides it. */
export function winningRule<R extends PayeeRule>(holding: readonly R[]): R | null {
  const [first] = [...holding].sort(comparePayeeRules);
  if (!first || isText(first.match_type)) return first ?? null;
  const onBankData = holding.filter((rule) => !isText(rule.match_type) && (rule.weight ?? 0) === (first.weight ?? 0));
  const [old] = onBankData
    .filter((rule) => expressionOf(rule) !== null)
    .sort((a, b) => expressionOf(b)!.length - expressionOf(a)!.length || age(a) - age(b));
  if (!old) return first;
  const [written] = onBankData.filter((rule) => expressionOf(rule) === null).sort(comparePayeeRules);
  // In the order given, for the last tie.
  return onBankData.filter((rule) => rule === old || rule === written).sort(comparePayeeRules)[0]!;
}

/** The rules in the order they win a row they all hold for. */
export function inWinningOrder<R extends PayeeRule>(rules: readonly R[]): R[] {
  let left = [...rules];
  const ordered: R[] = [];
  for (let next = winningRule(left); next; next = winningRule(left)) {
    const taken = next;
    ordered.push(taken);
    left = left.filter((rule) => rule !== taken);
  }
  return ordered;
}

/** Sort once for a batch. Individual lookups stop at the first match, unless a rule comes from an old expression. */
export function payeeMatcher<R extends PayeeRule>(rules: readonly R[], holds: RuleJudge = payeeRuleHolds) {
  const ordered = [...rules].sort(comparePayeeRules);
  const hasOld = rules.some((rule) => expressionOf(rule) !== null);
  return (row: PayeeRuleRow): R | null =>
    hasOld ? winningRule(rules.filter((rule) => holds(rule, row))) : (ordered.find((rule) => holds(rule, row)) ?? null);
}

export function pickRule<R extends PayeeRule>(rules: readonly R[], row: PayeeRuleRow): R | null {
  return payeeMatcher(rules)(row);
}
