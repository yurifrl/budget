/**
 * Renaming rules that are or were an expression, judged both ways (budget-k3hh): by the bank's JSON, which decides, and by the typed
 * columns, which take over when the JSON is deleted (budget-wsl8). The sync and the import show every row they judge to a
 * `RuleShadow`, which counts per rule where the two differ. It decides nothing, and keeps nothing of the row.
 */
import { expressionOf, payeeMatcher, payeeRuleHolds, typedRuleHolds, type PayeeRuleFacts, type PayeeRuleRow } from '@shared/domain/payee-rule-match';

import type { Queryable } from '../../core/db';
import type { LoadedRenameRule } from '../store/rename-rules';
import { addShadowCounts, type ShadowCounts } from '../store/rule-shadow';

/** What the two judgements of one row differ in; null when they agree. */
export interface Difference<R> {
  takes: R[];
  loses: R[];
  /** Who decides the row now, and who would. */
  now: R | null;
  then: R | null;
}

/** Judges rows both ways. `rules`: the budget's rules that can fire. */
export function ruleComparer<R extends LoadedRenameRule>(rules: readonly R[]): { expressions: R[]; compare: (row: PayeeRuleRow) => Difference<R> | null } {
  const expressions = rules.filter((rule) => expressionOf(rule) !== null);
  const [now, then] = [payeeMatcher(rules), payeeMatcher(rules, typedRuleHolds)];
  return {
    expressions,
    compare(row) {
      const takes: R[] = [];
      const loses: R[] = [];
      for (const rule of expressions) {
        const holds = payeeRuleHolds(rule, row);
        if (holds !== typedRuleHolds(rule, row)) (holds ? loses : takes).push(rule);
      }
      return takes.length + loses.length === 0 ? null : { takes, loses, now: now(row), then: then(row) };
    },
  };
}

/** The rules of a difference that give the row to another payee, or to none. */
export const movers = <R extends LoadedRenameRule>({ takes, loses, now, then }: Difference<R>): R[] =>
  now?.payee_id === then?.payee_id ? [] : [...takes.filter((rule) => rule === then), ...loses.filter((rule) => rule === now)];

export interface RuleShadow {
  /** A row that is being judged by `rules`; the same object of the bank or the file counts once. */
  see(rules: readonly LoadedRenameRule[], text: string, facts: PayeeRuleFacts | null): void;
  save(db: Queryable): Promise<void>;
}

export function createRuleShadow(budgetId: string): RuleShadow {
  const counts = new Map<string, ShadowCounts>();
  const seen = new WeakSet<object>();
  const comparers = new WeakMap<readonly LoadedRenameRule[], ReturnType<typeof ruleComparer<LoadedRenameRule>>>();
  return {
    see(rules, text, facts) {
      if (facts === null) return;
      if (typeof facts.metadata === 'object' && facts.metadata !== null) {
        if (seen.has(facts.metadata)) return;
        seen.add(facts.metadata);
      }
      let comparer = comparers.get(rules);
      if (!comparer) comparers.set(rules, (comparer = ruleComparer(rules.filter((rule) => !rule.dead))));
      const { expressions, compare } = comparer;
      if (expressions.length === 0) return;
      const count = (rule: LoadedRenameRule, what: 'judged' | 'takes' | 'loses' | 'other_payee') => {
        const entry = counts.get(rule.id) ?? { rule_id: rule.id, expression: expressionOf(rule)!, judged: 0, takes: 0, loses: 0, other_payee: 0 };
        entry[what] += 1;
        counts.set(rule.id, entry);
      };
      for (const rule of expressions) count(rule, 'judged');
      const difference = compare({ ...facts, text });
      if (!difference) return;
      for (const rule of difference.takes) count(rule, 'takes');
      for (const rule of difference.loses) count(rule, 'loses');
      for (const rule of movers(difference)) count(rule, 'other_payee');
    },
    async save(db) {
      await addShadowCounts(db, budgetId, [...counts.values()]);
      counts.clear();
    },
  };
}
