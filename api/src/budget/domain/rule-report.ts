/**
 * What would change if the renaming rules that are or were an expression were judged on the typed columns today, as they are once the
 * JSON is deleted (budget-wsl8): over every stored row, and over every row a sync or import judged since the counting began
 * (`./rule-shadow`). Reads only.
 */
import type { Pool } from 'pg';

import type { MatchExpr } from '@shared/domain/metadata-match';
import { parseMatchExpression } from '@shared/domain/metadata-match';
import type { ConversionReason } from '@shared/domain/metadata-rule-conversion';
import { expressionOf } from '@shared/domain/payee-rule-match';
import { typedExpression } from '@shared/domain/typed-expression';

import { loadBudgetRules, type LoadedRenameRule } from '../store/rename-rules';
import * as store from '../store/rule-conversion';
import { listShadowCounts } from '../store/rule-shadow';
import { movers, ruleComparer } from './rule-shadow';

interface Counts {
  takes: number;
  loses: number;
  other_payee: number;
}

export interface RuleDifference {
  budget_id: string;
  rule_id: string;
  payee_name: string;
  expression: string;
  /** Why the columns cannot answer it at all; null when they can. */
  unanswered: ConversionReason | null;
  stored: Counts;
  /** Rows judged since the counting began; null when there was none. */
  since: (Counts & { judged: number; at: string }) | null;
}

/** A stored row that carries a rule's value in another spelling, which the columns do not keep: a person has to say whose it is. */
export interface SpelledRow {
  budget_id: string;
  transaction_id: string;
  date: string;
  amount: number;
  text: string | null;
  /** The rule that would take it, and the value as the bank sent it. */
  expression: string;
  sent: string[];
  payee_now: string | null;
  payee_then: string | null;
}

/** Rules of different payees that say the same but for the spelling. */
export interface SpelledRules {
  budget_id: string;
  rules: { rule_id: string; payee_name: string; expression: string }[];
}

export interface TypedRulesReport {
  rules: RuleDifference[];
  /** Stored rows compared. */
  rows: number;
  spelled_rows: SpelledRow[];
  spelled_rules: SpelledRules[];
}

const PAGE = 1000;
const differs = (counts: Counts | null): boolean => counts !== null && counts.takes + counts.loses > 0;

/** What the object has where the expression looks. */
function valuesAsked(expr: MatchExpr, json: unknown): string[] {
  if (expr.kind === 'path') {
    const value = expr.steps.reduce<unknown>((at, step) => (typeof at === 'object' && at !== null ? (at as Record<string, unknown>)[step] : undefined), json);
    return typeof value === 'string' || typeof value === 'number' ? [`${expr.steps.join('.')} ${JSON.stringify(value)}`] : [];
  }
  return 'left' in expr ? [...valuesAsked(expr.left, json), ...(expr.kind === 'pipe' ? [] : valuesAsked(expr.right, json))] : [];
}

function spelledRules(budgetId: string, rules: readonly LoadedRenameRule[]): SpelledRules[] {
  const byForm = new Map<string, LoadedRenameRule[]>();
  for (const rule of rules) {
    const typed = typedExpression(expressionOf(rule)!);
    if (typed.ok) byForm.set(JSON.stringify(typed.expr), [...(byForm.get(JSON.stringify(typed.expr)) ?? []), rule]);
  }
  return [...byForm.values()]
    .filter((same) => new Set(same.map((rule) => rule.payee_id)).size > 1)
    .map((same) => ({ budget_id: budgetId, rules: same.map((rule) => ({ rule_id: rule.id, payee_name: rule.replacement, expression: expressionOf(rule)! })) }));
}

export async function typedRulesReport(db: Pool): Promise<TypedRulesReport> {
  const report: TypedRulesReport = { rules: [], rows: 0, spelled_rows: [], spelled_rules: [] };
  for (const budgetId of await store.budgetsWithExpressions(db)) {
    const rules = (await loadBudgetRules(db, budgetId)).filter((rule) => !rule.dead);
    const { expressions, compare } = ruleComparer(rules);
    if (expressions.length === 0) continue;
    const stored = new Map<string, Counts>(expressions.map((rule) => [rule.id, { takes: 0, loses: 0, other_payee: 0 }]));
    for (let after = ''; ; ) {
      const rows = await store.listRowsForConversion(db, budgetId, after, PAGE);
      for (const row of rows) {
        const difference = compare({ ...row, text: row.bank_text ?? '' });
        if (!difference) continue;
        for (const rule of difference.takes) stored.get(rule.id)!.takes += 1;
        for (const rule of difference.loses) stored.get(rule.id)!.loses += 1;
        const moving = movers(difference);
        for (const rule of moving) stored.get(rule.id)!.other_payee += 1;
        const taker = moving.find((rule) => rule === difference.then);
        if (!taker) continue;
        const parsed = parseMatchExpression(expressionOf(taker)!);
        report.spelled_rows.push({
          budget_id: budgetId,
          transaction_id: row.id,
          date: row.date,
          amount: row.amount,
          text: row.bank_text,
          expression: expressionOf(taker)!,
          sent: parsed.ok ? valuesAsked(parsed.expr, row.metadata) : [],
          payee_now: difference.now?.replacement ?? null,
          payee_then: taker.replacement,
        });
      }
      report.rows += rows.length;
      if (rows.length < PAGE) break;
      after = rows.at(-1)!.id;
    }
    const later = new Map((await listShadowCounts(db, budgetId)).map((counts) => [counts.rule_id, counts]));
    for (const rule of expressions) {
      const expression = expressionOf(rule)!;
      const typed = typedExpression(expression);
      const counted = later.get(rule.id);
      report.rules.push({
        budget_id: budgetId,
        rule_id: rule.id,
        payee_name: rule.replacement,
        expression,
        unanswered: typed.ok ? null : typed.reason,
        stored: stored.get(rule.id)!,
        // Counts of an expression the rule had before say nothing about this one.
        since: counted?.expression === expression ? { judged: counted.judged, takes: counted.takes, loses: counted.loses, other_payee: counted.other_payee, at: counted.since } : null,
      });
    }
    report.spelled_rules.push(...spelledRules(budgetId, expressions));
  }
  return report;
}

/** The rules whose typed form has differed on any row. */
export const differingRules = (report: TypedRulesReport): RuleDifference[] => report.rules.filter((rule) => differs(rule.stored) || differs(rule.since));

/** The report in lines that name nobody. The first ends in "0 differences" when nothing would change. */
export function typedRulesSummary(report: TypedRulesReport): string[] {
  const sum = (of: (rule: RuleDifference) => number) => report.rules.reduce((total, rule) => total + of(rule), 0);
  const differing = differingRules(report);
  const since = report.rules.flatMap((rule) => (rule.since ? [rule.since.at] : [])).sort()[0];
  const later = since === undefined ? 'no later row judged yet' : `${sum((rule) => rule.since?.judged ?? 0)} judgements since ${since.slice(0, 16)}`;
  const unseen = report.rules.filter((rule) => !rule.since).length;
  const found =
    differing.length === 0
      ? '0 differences'
      : `${differing.length} rules differ (${report.rules.filter((rule) => differs(rule.stored)).length} on stored rows, ${report.rules.filter((rule) => differs(rule.since)).length} on rows judged since); ` +
        `another payee for ${sum((rule) => rule.stored.other_payee)} stored rows and in ${sum((rule) => rule.since?.other_payee ?? 0)} later judgements`;
  return [
    `typed columns in place of the JSON: ${report.rules.length} rules from an expression, ${report.rows} stored rows, ${later}: ${found}`,
    `${report.rules.filter((rule) => rule.unanswered).length} of these rules cannot be answered by the columns; ${unseen} have judged no later row`,
    `for the owner to decide: ${report.spelled_rows.length} stored rows and ${report.spelled_rules.length} sets of rules of different payees differ only in how a value is written`,
  ];
}
