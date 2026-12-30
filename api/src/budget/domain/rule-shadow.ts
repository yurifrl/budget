/**
 * Renaming rules that are or were an expression, judged both ways (budget-k3hh): by the bank's JSON, which decides, and by the typed
 * columns, which take over when the JSON is deleted (budget-wsl8). The sync and the import show every row they judge to a
 * `RuleShadow`, which counts per rule where the two differ. It decides nothing, and keeps nothing of the row.
 */
import { expressionOf, payeeMatcher, payeeRuleHolds, typedRuleHolds, type PayeeRuleFacts, type PayeeRuleRow } from '@shared/domain/payee-rule-match';

import type { Queryable } from '../../core/db';
import type { LoadedRenameRule } from '../store/rename-rules';
import { addShadowCounts, type ShadowCounts } from '../store/rule-shadow';

/** One row judged both ways. */
export interface Judgement<R> {
  /** The rules that hold by the JSON or by the columns, and of them those that hold by one only. */
  held: R[];
  takes: R[];
  loses: R[];
  /** Who decides the row now, and who would; null where no rule differs. */
  now: R | null;
  then: R | null;
}

/** Judges rows both ways. A rule of a closed account is compared too, since the account can be opened again, but decides no row. */
export function ruleComparer<R extends LoadedRenameRule>(rules: readonly R[]): { expressions: R[]; compare: (row: PayeeRuleRow) => Judgement<R> } {
  const expressions = rules.filter((rule) => expressionOf(rule) !== null);
  const live = rules.filter((rule) => !rule.dead);
  const [now, then] = [payeeMatcher(live), payeeMatcher(live, typedRuleHolds)];
  return {
    expressions,
    compare(row) {
      const held: R[] = [];
      const takes: R[] = [];
      const loses: R[] = [];
      for (const rule of expressions) {
        const [before, after] = [payeeRuleHolds(rule, row), typedRuleHolds(rule, row)];
        if (before || after) held.push(rule);
        if (before !== after) (before ? loses : takes).push(rule);
      }
      // Who wins is asked only where it can matter: this runs for every row of a sync.
      const same = takes.length + loses.length === 0;
      return { held, takes, loses, now: same ? null : now(row), then: same ? null : then(row) };
    },
  };
}

/** The rules that give the row to another payee, or to none. */
export const movers = <R extends LoadedRenameRule>({ takes, loses, now, then }: Judgement<R>): R[] =>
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
      if (!comparer) comparers.set(rules, (comparer = ruleComparer(rules)));
      const { expressions, compare } = comparer;
      if (expressions.length === 0) return;
      const count = (rule: LoadedRenameRule, what: 'judged' | 'held' | 'takes' | 'loses' | 'other_payee') => {
        const entry = counts.get(rule.id) ?? { rule_id: rule.id, expression: expressionOf(rule)!, judged: 0, held: 0, takes: 0, loses: 0, other_payee: 0 };
        entry[what] += 1;
        counts.set(rule.id, entry);
      };
      for (const rule of expressions) count(rule, 'judged');
      const judgement = compare({ ...facts, text });
      for (const rule of judgement.held) count(rule, 'held');
      for (const rule of judgement.takes) count(rule, 'takes');
      for (const rule of judgement.loses) count(rule, 'loses');
      for (const rule of movers(judgement)) count(rule, 'other_payee');
    },
    async save(db) {
      await addShadowCounts(db, budgetId, [...counts.values()]);
      counts.clear();
    },
  };
}
