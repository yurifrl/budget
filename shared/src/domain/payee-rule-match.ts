/**
 * Which payee rule decides an imported row: text rules (the renaming rules of
 * `./payees`) plus metadata rules, a jq-subset expression over the row's
 * original statement/provider data (`./metadata-match`).
 *
 * Order, most specific first:
 * 1. `metadata` rules that hold for the row's metadata (skipped when the row
 *    has none, and when the condition does not parse);
 * 2. text rules, decided by `findRenameRule`: `is`, then `starts_with` /
 *    `ends_with`, then `contains`, matched case-insensitively on the text as
 *    handed in (callers trim it, as for every text rule).
 * Ties inside a tier: the longest condition, then the oldest rule
 * (`created_at` when given; a rule without one counts as newest; otherwise
 * the order given, so callers list the oldest rule first, as for
 * `findRenameRule`).
 */

import { evaluateMatch, parseMatchExpression, type MatchExpr } from './metadata-match';
import { findRenameRule, ruleMatchTypes, type RuleMatchType } from './payees';

/** Every match type a payee rule can have: the text ones plus `metadata` (a jq-subset expression). */
export type PayeeRuleMatchType = RuleMatchType | 'metadata';
export const payeeRuleMatchTypes: readonly PayeeRuleMatchType[] = [...ruleMatchTypes, 'metadata'];

/** The longest pattern of a TEXT rule (a metadata rule may be up to `MAX_EXPRESSION_LENGTH`). */
export const MAX_TEXT_RULE_LENGTH = 200;

export interface PayeeRule {
  match_type: PayeeRuleMatchType;
  /** The text pattern, or the jq-subset expression of a `metadata` rule. */
  condition: string;
  /** ISO timestamp; the tie-break between equally specific rules (absent: the order given). */
  created_at?: string;
}

export interface PayeeRuleRow {
  /** The statement or bank text that text rules match. */
  text: string;
  /** The row's original data (parsed statement row, provider transaction), or null. */
  metadata: unknown;
}

function age(rule: PayeeRule): number {
  const at = rule.created_at === undefined ? Number.NaN : Date.parse(rule.created_at);
  return Number.isNaN(at) ? Number.POSITIVE_INFINITY : at;
}

/** Oldest first; stable, so undated rules keep the order given. */
function oldestFirst<R extends PayeeRule>(rules: readonly R[]): R[] {
  return [...rules].sort((a, b) => {
    const [x, y] = [age(a), age(b)];
    return x === y ? 0 : x < y ? -1 : 1;
  });
}

const PARSE_CACHE_LIMIT = 256;
const parsed = new Map<string, MatchExpr | null>();

/** The parsed condition (null: it does not parse), cached: a sync judges every row against the same few rules. */
function compiled(condition: string): MatchExpr | null {
  let expr = parsed.get(condition);
  if (expr === undefined) {
    const result = parseMatchExpression(condition);
    expr = result.ok ? result.expr : null;
    if (parsed.size >= PARSE_CACHE_LIMIT) parsed.clear();
    parsed.set(condition, expr);
  }
  return expr;
}

function metadataHolds(rule: PayeeRule, metadata: unknown): boolean {
  const expr = compiled(rule.condition);
  return expr !== null && evaluateMatch(expr, metadata);
}

/** The rule that decides `row`, or null when none matches (see the module doc). */
export function pickRule<R extends PayeeRule>(rules: readonly R[], row: PayeeRuleRow): R | null {
  const ordered = oldestFirst(rules);

  if (row.metadata != null) {
    let best: R | null = null;
    for (const rule of ordered) {
      if (rule.match_type !== 'metadata' || !metadataHolds(rule, row.metadata)) continue;
      if (best === null || rule.condition.length > best.condition.length) best = rule;
    }
    if (best !== null) return best;
  }

  const textRules = ordered.flatMap((rule) =>
    rule.match_type === 'metadata' ? [] : [{ rule, condition: rule.condition, match_type: rule.match_type, replacement: '' }],
  );
  return findRenameRule(textRules, row.text)?.rule ?? null;
}
