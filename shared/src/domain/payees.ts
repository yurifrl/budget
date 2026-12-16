/**
 * Pure payee-domain functions: rename-rule matching, rule application, and the
 * category a payee's own history suggests. No IO — server routes (and
 * transaction creation) supply data and persist results.
 */

/**
 * The match types the released clients know (the single-rule endpoint and the
 * `rename_match_type` field of a payee row only ever carry these two).
 */
export type MatchType = 'is' | 'contains';
/**
 * The word released clients send on budget_payees_set_categorization. It is no
 * longer a stored mode: `fixed` keeps the payee's category answer, `auto` and
 * `never` clear it (budget-oe8f).
 */
export type CategorizationMode = 'auto' | 'fixed' | 'never';

/** Every match type a renaming rule can have: the released two plus "starts with" and "ends with". */
export type RuleMatchType = MatchType | 'starts_with' | 'ends_with';

/** Runtime value lists shared by zod validation and client pickers. */
export const matchTypes: readonly MatchType[] = ['contains', 'is'];
export const ruleMatchTypes: readonly RuleMatchType[] = ['is', 'starts_with', 'ends_with', 'contains'];
export const categorizationModes: readonly CategorizationMode[] = ['auto', 'fixed', 'never'];

/** Dropdown labels for matchTypes (Manage Payees renaming section). */
export const matchTypeLabels: Record<MatchType, string> = { contains: 'Contains', is: 'Is' };
export const ruleMatchTypeLabels: Record<RuleMatchType, string> = {
  is: 'Is',
  starts_with: 'Starts with',
  ends_with: 'Ends with',
  contains: 'Contains',
};

/**
 * One renaming rule, owned by the payee whose name is the target: "imported
 * text that <is | contains | starts with | ends with> X is renamed to this
 * payee". A matching rule ASSIGNS the transaction to that payee; the imported
 * text is kept as the row's import name, never spliced into the payee name.
 * A payee holds any number of rules.
 */
export interface RenameRule {
  /** Statement text the rule matches. */
  condition: string;
  match_type: RuleMatchType;
  /** The owning payee's name (rename target). */
  replacement: string;
}

/**
 * The ONE comparison form of a rule's pattern and of a text, shared by the matcher
 * and by the frozen earlier matcher (api `domain/legacy-rename.ts`): exactly what
 * main did, `String.prototype.toLowerCase()` and nothing else. No trimming, no
 * collapsing of repeated spaces, no accent folding ("pão" and "pao" differ, "Ç" and
 * "ç" do not). The callers trim the TEXT they hand in (bank sync and statement
 * import trim the bank text; the contract trims a pattern when it is written), as
 * they always did; a pattern or a text holding two spaces matches only the same two
 * spaces.
 */
export function normalizeRuleText(text: string): string {
  return text.toLowerCase();
}

/** Shortest pattern a NEW "contains", "starts with" or "ends with" rule may have (shorter ones swallow nearly every text); stored shorter ones keep working. */
export const MIN_RULE_PATTERN_LENGTH = 2;

/** How specific a rule is: lower first. `is` < `starts with` = `ends with` < `contains`. */
function specificity(type: RuleMatchType): number {
  return type === 'is' ? 0 : type === 'contains' ? 2 : 1;
}

function fires(type: RuleMatchType, needle: string, hay: string): boolean {
  if (needle === '') return false;
  switch (type) {
    case 'is':
      return hay === needle;
    case 'starts_with':
      return hay.startsWith(needle);
    case 'ends_with':
      return hay.endsWith(needle);
    case 'contains':
      return hay.includes(needle);
  }
}

/** Does one rule fire for this raw payee name? Case-insensitive, whitespace-insensitive. */
export function matchRule(rule: RenameRule, name: string): boolean {
  return fires(rule.match_type, normalizeRuleText(rule.condition), normalizeRuleText(name));
}

/**
 * The rule that decides a text, or null. When several rules match (of one payee
 * or of several), the most specific wins: `is`, then `starts with` / `ends
 * with`, then `contains`; then the longest pattern; then the earliest in
 * `rules`, so callers list the oldest rule first. Deterministic whatever the
 * rules' number.
 */
export function findRenameRule<R extends RenameRule>(rules: readonly R[], name: string): R | null {
  const hay = normalizeRuleText(name);
  let best: { rule: R; rank: number; length: number } | null = null;
  for (const rule of rules) {
    const needle = normalizeRuleText(rule.condition);
    if (!fires(rule.match_type, needle, hay)) continue;
    const rank = specificity(rule.match_type);
    if (best === null || rank < best.rank || (rank === best.rank && needle.length > best.length)) {
      best = { rule, rank, length: needle.length };
    }
  }
  return best?.rule ?? null;
}

/**
 * The payee name a text resolves to: the winning rule's payee (see
 * `findRenameRule`), whole; the name unchanged when no rule matches.
 */
export function applyRules(rules: readonly RenameRule[], name: string): string {
  return findRenameRule(rules, name)?.replacement ?? name;
}

/**
 * The two columns a payee's standing answer lives in (budget-oe8f). No third
 * mechanism: `default_category_id` IS the category answer, `transfer_rule =
 * 'account'` IS the transfer answer, and `transfer_rule_account_id` is only
 * where a missing other side would be created.
 */
export interface PayeeAnswerColumns {
  default_category_id: string | null;
  transfer_rule: string | null;
  transfer_rule_account_id: string | null;
}

/**
 * A payee's standing answer: one instruction covering every row of that payee.
 * A category answer carries a category and nothing else; a transfer answer
 * carries at most the account where a missing other side would be created.
 */
export type PayeeAnswer =
  | { kind: 'category'; category_id: string }
  | { kind: 'transfer'; account_id: string | null };

/**
 * The answer those columns hold, or null. A transfer answer wins over a stray
 * category: the two are mutually exclusive by construction (the set operation
 * clears the other side), and a row that is a transfer never takes a category.
 */
export function payeeAnswerOf(cols: PayeeAnswerColumns): PayeeAnswer | null {
  if (cols.transfer_rule === 'account') {
    return { kind: 'transfer', account_id: cols.transfer_rule_account_id };
  }
  if (cols.default_category_id !== null) {
    return { kind: 'category', category_id: cols.default_category_id };
  }
  return null;
}

/**
 * The same answer as the released clients (app-v2026.12.16 and older) read it:
 * `categorization_mode` is derived, never stored — `fixed` with a category
 * answer, `never` otherwise — and `transfer_rule` is `account` or null.
 */
export function legacyPayeeFields(answer: PayeeAnswer | null): {
  categorization_mode: CategorizationMode;
  default_category_id: string | null;
  transfer_rule: 'account' | null;
  transfer_rule_account_id: string | null;
} {
  return {
    categorization_mode: answer?.kind === 'category' ? 'fixed' : 'never',
    default_category_id: answer?.kind === 'category' ? answer.category_id : null,
    transfer_rule: answer?.kind === 'transfer' ? 'account' : null,
    transfer_rule_account_id: answer?.kind === 'transfer' ? answer.account_id : null,
  };
}

/**
 * Majority category among the payee's last transactions (the caller supplies
 * the most recent few — the payee admin list uses the last 3): a category
 * holding more than half of the categorized rows wins; a split (all
 * disagreeing) invents nothing and returns null. Null category rows carry no
 * signal. Pure — the server's SQL assembles the same input.
 */
export function inferDefaultCategory(
  rows: readonly { category_id: string | null }[],
): string | null {
  const counts = new Map<string, number>();
  let total = 0;
  for (const row of rows) {
    if (row.category_id === null) continue;
    counts.set(row.category_id, (counts.get(row.category_id) ?? 0) + 1);
    total += 1;
  }
  for (const [category_id, count] of counts) {
    if (count * 2 > total) return category_id;
  }
  return null;
}
