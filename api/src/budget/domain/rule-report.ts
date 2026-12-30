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

import { loadBudgetRules } from '../store/rename-rules';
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

/** A stored row that would get another payee, or none, by a rule the columns can answer: a person has to say whose it is. */
export interface MovedRow {
  budget_id: string;
  transaction_id: string;
  date: string;
  amount: number;
  text: string | null;
  /** The rule that takes it or loses it, and what the bank sent where it looks. */
  expression: string;
  sent: string[];
  payee_now: string | null;
  payee_then: string | null;
}

export interface TypedRulesReport {
  rules: RuleDifference[];
  /** Stored rows compared. */
  rows: number;
  moved_rows: MovedRow[];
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

export async function typedRulesReport(db: Pool): Promise<TypedRulesReport> {
  const report: TypedRulesReport = { rules: [], rows: 0, moved_rows: [] };
  for (const budgetId of await store.budgetsWithExpressions(db)) {
    const rules = (await loadBudgetRules(db, budgetId)).filter((rule) => !rule.dead);
    const { expressions, compare } = ruleComparer(rules);
    if (expressions.length === 0) continue;
    const answered = new Set(expressions.filter((rule) => typedExpression(expressionOf(rule)!).ok));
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
        const mover = moving.find((rule) => answered.has(rule));
        if (!mover) continue;
        const expression = expressionOf(mover)!;
        const parsed = parseMatchExpression(expression);
        report.moved_rows.push({
          budget_id: budgetId,
          transaction_id: row.id,
          date: row.date,
          amount: row.amount,
          text: row.bank_text,
          expression,
          sent: parsed.ok ? valuesAsked(parsed.expr, row.metadata) : [],
          payee_now: difference.now?.replacement ?? null,
          payee_then: difference.then?.replacement ?? null,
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
    `for the owner to decide: ${report.moved_rows.length} stored rows would get another payee by a rule the columns can answer`,
  ];
}
