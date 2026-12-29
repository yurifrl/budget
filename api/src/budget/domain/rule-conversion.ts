/**
 * Turning the stored `metadata` renaming rules into field rules (budget-xbap). A rule converts only when two things hold:
 *  1. its expression says exactly what field conditions can say (`convertMetadataCondition`);
 *  2. over every stored row, the field rule holds for exactly the rows the expression held for. When the plain rule would
 *     also take rows of the other kind of source (an expression over a file's data now also fits a bank row), it is kept to
 *     its own source with a `source` condition; any other difference refuses it.
 * Every other rule stays as it was, is recorded with the reason and is listed for its owner; it never fires.
 *
 * The worker runs this after the bank columns are filled. It looks only at rules that are still `metadata`, so running it again
 * changes nothing, or converts a rule whose rows have been filled since.
 */
import type { Pool, PoolClient } from 'pg';

import { fieldRuleHolds, fieldRuleText, type FieldConditions } from '@shared/domain/field-rule';
import { evaluateMatch, parseMatchExpression, type MatchExpr } from '@shared/domain/metadata-match';
import { convertMetadataCondition, type ConversionReason } from '@shared/domain/metadata-rule-conversion';
import { pickRule } from '@shared/domain/payee-rule-match';

import { withImportLock } from '../store/rename-apply';
import { findRuleHolder, guardRuleWrite } from '../store/rename-rules';
import * as store from '../store/rule-conversion';

export interface RuleOutcome {
  budget_id: string;
  rule_id: string;
  payee_name: string;
  old_condition: string;
  /** The field rule it became (or would become, on a dry run). */
  new_condition: string | null;
  reason: ConversionReason | null;
  rows_before: number;
  rows_after: number | null;
}

export interface ConversionResult {
  converted: RuleOutcome[];
  not_converted: RuleOutcome[];
  /** Rules left for the next run: rows they held for do not have their bank columns yet. */
  waiting: number;
  /** Rows two or more old rules held for where another payee's rule comes first now. */
  winner_changed: number;
  /** Budgets that could not be gone through (a sync held the lock too long, or an error); the next run takes them up. */
  failed: number;
}

const PAGE = 1000;

/** One field rule the old expression could become, against every row. */
interface Reading {
  conditions: FieldConditions;
  /** Rows it holds for. */
  after: number;
  /** Rows only one of the two holds for. */
  different: number;
}

interface Candidate {
  rule: store.MetadataRule;
  expr: MatchExpr | null;
  refused: ConversionReason | null;
  needsProof: ConversionReason | null;
  before: number;
  /** Rows it held for that have no typed copy yet. */
  unfilled: number;
  /** The plain field rule, then the one kept to its own source. */
  readings: Reading[];
}

function candidateOf(rule: store.MetadataRule): Candidate {
  const parsed = parseMatchExpression(rule.condition);
  const converted = convertMetadataCondition(rule.condition);
  const variants = !converted.ok ? [] : [converted.conditions, ...(converted.source ? [{ ...converted.conditions, source: converted.source }] : [])];
  return {
    rule,
    expr: parsed.ok ? parsed.expr : null,
    refused: converted.ok ? null : converted.reason,
    needsProof: converted.ok ? converted.needsProof : null,
    before: 0,
    unfilled: 0,
    readings: variants.map((conditions) => ({ conditions, different: 0, after: 0 })),
  };
}

/** Read every row once. Returns, for each row several rules held for, those rules (for `countWinnerChanges`). */
async function readRows(db: PoolClient, budgetId: string, candidates: readonly Candidate[]): Promise<{ row: store.ConversionRow; held: Candidate[] }[]> {
  const contested: { row: store.ConversionRow; held: Candidate[] }[] = [];
  for (let after = ''; ; ) {
    const rows = await store.listRowsForConversion(db, budgetId, after, PAGE);
    for (const row of rows) {
      const held: Candidate[] = [];
      for (const candidate of candidates) {
        const before = candidate.expr !== null && evaluateMatch(candidate.expr, row.metadata);
        if (before) {
          held.push(candidate);
          candidate.before += 1;
          if (!row.filled) candidate.unfilled += 1;
        }
        for (const reading of candidate.readings) {
          const now = fieldRuleHolds(reading.conditions, row.bank_fields);
          if (now) reading.after += 1;
          if (now !== before) reading.different += 1;
        }
      }
      if (held.length > 1) contested.push({ row: { ...row, metadata: null }, held });
    }
    if (rows.length < PAGE) return contested;
    after = rows.at(-1)!.id;
  }
}

/** The order among `metadata` rules was weight, then the longest expression, then age (the order given). */
const oldWinner = (held: readonly Candidate[]): Candidate =>
  [...held].sort((a, b) => b.rule.weight - a.rule.weight || b.rule.condition.length - a.rule.condition.length)[0]!;

function countWinnerChanges(contested: Awaited<ReturnType<typeof readRows>>, conditionOf: ReadonlyMap<string, string>): number {
  let changed = 0;
  for (const { row, held } of contested) {
    const before = oldWinner(held);
    if (!conditionOf.has(before.rule.id)) continue;
    const rules = held.flatMap(({ rule }) => {
      const condition = conditionOf.get(rule.id);
      return condition === undefined ? [] : [{ match_type: 'field' as const, condition, weight: rule.weight, payee: rule.payee_id }];
    });
    if (pickRule(rules, { text: '', bank_fields: row.bank_fields })?.payee !== before.rule.payee_id) changed += 1;
  }
  return changed;
}

/** Decide, and unless `dryRun` write, every old rule of a budget whose import lock the caller holds. */
async function convertBudget(db: PoolClient, budgetId: string, opts: { dryRun: boolean; final: boolean }): Promise<Omit<ConversionResult, 'failed'>> {
  const candidates = (await store.listMetadataRules(db, budgetId)).map(candidateOf);
  const result: Omit<ConversionResult, 'failed'> = { converted: [], not_converted: [], waiting: 0, winner_changed: 0 };
  if (candidates.length === 0) return result;
  const contested = await readRows(db, budgetId, candidates);
  const conditionOf = new Map<string, string>();
  const taken = new Set<string>();

  for (const candidate of candidates) {
    const { rule, before, readings } = candidate;
    const same = readings.filter((reading) => reading.different === 0);
    let reason = candidate.refused ?? (same.length === 0 ? 'different_rows' : before === 0 ? candidate.needsProof : null);
    // A guessed document that no row proves stays a guess, whatever the reason its rows differ.
    if (reason === 'different_rows' && candidate.needsProof) reason = candidate.needsProof;
    if (reason !== null && candidate.refused === null && candidate.unfilled > 0 && !opts.final) {
      result.waiting += 1;
      continue;
    }
    let chosen: { text: string; after: number } | null = null;
    if (reason === null) {
      for (const reading of same) {
        const text = fieldRuleText(reading.conditions);
        if (taken.has(text.toLowerCase()) || (await findRuleHolder(db, budgetId, 'field', text, rule.id))) continue;
        chosen = { text, after: reading.after };
        break;
      }
      if (chosen && !opts.dryRun) {
        const written = await guardRuleWrite(db, () => store.rewriteRule(db, budgetId, rule.id, chosen!.text));
        if (!written.ok) chosen = null;
      }
      if (!chosen) reason = 'same_rule_exists';
    }
    const outcome: RuleOutcome = {
      budget_id: budgetId,
      rule_id: rule.id,
      payee_name: rule.payee_name,
      old_condition: rule.condition,
      new_condition: chosen?.text ?? null,
      reason,
      rows_before: before,
      rows_after: chosen?.after ?? readings[0]?.after ?? null,
    };
    if (chosen) {
      taken.add(chosen.text.toLowerCase());
      conditionOf.set(rule.id, chosen.text);
    }
    (chosen ? result.converted : result.not_converted).push(outcome);
    if (opts.dryRun) continue;
    if (chosen) await store.rewriteUndoRecords(db, budgetId, rule.id, rule.condition, chosen.text);
    await store.recordConversion(db, budgetId, {
      ruleId: rule.id,
      oldCondition: rule.condition,
      newCondition: outcome.new_condition,
      reason,
      rowsBefore: before,
      rowsAfter: outcome.rows_after,
    });
  }
  result.winner_changed = countWinnerChanges(contested, conditionOf);
  return result;
}

/**
 * Convert the `metadata` rules of every budget. `final`: the bank columns are as filled as they will be, so a rule whose rows
 * still lack them is decided too instead of waiting.
 */
export async function convertMetadataRules(db: Pool, opts: { dryRun?: boolean; final?: boolean } = {}): Promise<ConversionResult> {
  const result: ConversionResult = { converted: [], not_converted: [], waiting: 0, winner_changed: 0, failed: 0 };
  for (const budgetId of await store.budgetsWithMetadataRules(db)) {
    try {
      const done = await withImportLock(db, budgetId, (client) => convertBudget(client, budgetId, { dryRun: opts.dryRun ?? false, final: opts.final ?? false }), '5min');
      result.converted.push(...done.converted);
      result.not_converted.push(...done.not_converted);
      result.waiting += done.waiting;
      result.winner_changed += done.winner_changed;
    } catch (err) {
      result.failed += 1;
      console.warn(`rule conversion: budget ${budgetId} stopped: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return result;
}
