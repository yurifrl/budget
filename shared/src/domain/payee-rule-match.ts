/**
 * Which payee rule decides an imported row: text rules (the renaming rules of
 * `./payees`) plus metadata rules, a jq-subset expression over the row's
 * original statement/provider data (`./metadata-match`).
 *
 * Order, most specific first:
 * 1. `metadata` rules that hold for the row's metadata (skipped when the row
 *    has none, and when the condition does not parse);
 * 2. text rules, decided by `findRenameRule`: `is`, then `starts` / `ends`,
 *    then `contains`, matched case-insensitively on the text as handed in
 *    (callers trim it, as for every text rule).
 * Ties inside a tier: the longest condition, then the oldest rule
 * (`createdAt`; a rule without one counts as newest, then the order given).
 */

import { evaluateMatch, parseMatchExpression } from "./metadata-match";
import { findRenameRule, type RuleMatchType } from "./payees";

export type PayeeRuleMatchType = "is" | "starts" | "ends" | "contains" | "metadata";

export interface PayeeRule {
  id: string;
  payeeId: string;
  matchType: PayeeRuleMatchType;
  /** The text pattern, or the jq-subset expression of a `metadata` rule. */
  condition: string;
  /** ISO timestamp; the tie-break between equally specific rules. */
  createdAt?: string;
}

export interface PayeeRuleRow {
  /** The statement or bank text that text rules match. */
  text: string;
  /** The row's original data (parsed statement row, provider transaction), or null. */
  metadata: unknown;
}

const TEXT_MATCH_TYPE: Record<Exclude<PayeeRuleMatchType, "metadata">, RuleMatchType> = {
  is: "is",
  starts: "starts_with",
  ends: "ends_with",
  contains: "contains",
};

function age(rule: PayeeRule): number {
  const at = rule.createdAt === undefined ? Number.NaN : Date.parse(rule.createdAt);
  return Number.isNaN(at) ? Number.POSITIVE_INFINITY : at;
}

/** Oldest first; stable, so undated rules keep the order given. */
function oldestFirst<R extends PayeeRule>(rules: readonly R[]): R[] {
  return [...rules].sort((a, b) => {
    const [x, y] = [age(a), age(b)];
    return x === y ? 0 : x < y ? -1 : 1;
  });
}

function metadataHolds(rule: PayeeRule, metadata: unknown): boolean {
  const parsed = parseMatchExpression(rule.condition);
  return parsed.ok && evaluateMatch(parsed.expr, metadata);
}

/** The rule that decides `row`, or null when none matches (see the module doc). */
export function pickRule<R extends PayeeRule>(rules: readonly R[], row: PayeeRuleRow): R | null {
  const ordered = oldestFirst(rules);

  if (row.metadata != null) {
    let best: R | null = null;
    for (const rule of ordered) {
      if (rule.matchType !== "metadata" || !metadataHolds(rule, row.metadata)) continue;
      if (best === null || rule.condition.length > best.condition.length) best = rule;
    }
    if (best !== null) return best;
  }

  const textRules = ordered.flatMap((rule) =>
    rule.matchType === "metadata"
      ? []
      : [{ rule, condition: rule.condition, match_type: TEXT_MATCH_TYPE[rule.matchType], replacement: rule.payeeId }],
  );
  return findRenameRule(textRules, row.text)?.rule ?? null;
}
