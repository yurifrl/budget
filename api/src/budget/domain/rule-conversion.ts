/**
 * Turning the stored `metadata` renaming rules into field rules (budget-xbap). A rule converts when its expression says exactly
 * what field conditions can say (`convertMetadataCondition`) and the stored rows agree. Every row is asked both ways; a row only
 * one of the two holds for refuses the rule, except when the difference is one the typed columns were made for:
 *  - the expression held through OUR side of the payment. Both rows of a transfer between two connected accounts carry both
 *    parties, so "the receiver is B" also held in B itself, where the other party is A;
 *  - the app cannot tell which side of the row is ours (its holder is not known, or it is a joint account): no rule can ask;
 *  - the row names the same party in another spelling, another mask, or only in its text.
 * When the plain rule would also take rows of the other kind of source (an expression over a file's data now also fits a bank
 * row), it is kept to its own source with a `source` condition.
 * Every other rule stays as it was, is recorded with the reason and is listed for its owner; it never fires.
 *
 * The worker runs this after the bank columns are filled. It looks only at rules that are still `metadata`, so running it again
 * changes nothing, or converts a rule whose rows have been filled since.
 */
import type { Pool, PoolClient } from 'pg';

import { fieldRuleHolds, fieldRuleText, type BankFields, type FieldConditions } from '@shared/domain/field-rule';
import { evaluateMatch, parseMatchExpression, type MatchExpr } from '@shared/domain/metadata-match';
import { convertMetadataCondition, type ConversionReason } from '@shared/domain/metadata-rule-conversion';
import { payeeMatcher } from '@shared/domain/payee-rule-match';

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
  /** Of `rows_before`: rows it held for through our own side only, and rows whose other party the app cannot tell. */
  rows_own_side: number;
  rows_undecided: number;
}

export interface ConversionResult {
  converted: RuleOutcome[];
  not_converted: RuleOutcome[];
  /** Rules left for the next run: rows they held for do not have their bank columns yet, or a person changed the rule meanwhile. */
  waiting: number;
  /** Stored rows a rule decided before whose like another payee's rule, or none, would decide now. */
  winner_changed: number;
  /** Budgets that could not be gone through (a sync held the lock too long, or an error); the next run takes them up. */
  failed: number;
}

const PAGE = 1000;

/** One field rule the old expression could become, against every row. */
interface Reading {
  conditions: FieldConditions;
  /** Rows it holds for, and those of them the expression held for too. */
  after: number;
  both: number;
  /** Rows only one of the two holds for, for no reason that is fine. */
  different: number;
  /** Branches of the rows both hold for, and of the rows only it holds for. */
  branches: Set<string | null>;
  newBranches: Set<string | null>;
}

interface Candidate {
  rule: store.MetadataRule;
  expr: MatchExpr | null;
  refused: ConversionReason | null;
  needsProof: ConversionReason | null;
  /** The kind of row the expression could hold for; null when both. */
  source: BankFields['source'];
  before: number;
  /** Of `before`: rows that have no typed copy yet, held through our own side, or whose other party is not known. */
  unfilled: number;
  ownSide: number;
  undecided: number;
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
    source: converted.ok ? converted.source : null,
    before: 0,
    unfilled: 0,
    ownSide: 0,
    undecided: 0,
    readings: variants.map((conditions) => ({ conditions, after: 0, both: 0, different: 0, branches: new Set(), newBranches: new Set() })),
  };
}

/** Why a row the expression held for is not one of the field rule's, when that is fine. */
function excuse(conditions: FieldConditions, row: store.ConversionRow): 'ownSide' | 'undecided' | null {
  if (conditions.direction === undefined) return null;
  const { direction } = row.bank_fields;
  if (direction === null) return row.bank_fields.source === 'bank' ? 'undecided' : null;
  const ours: BankFields = { ...row.bank_fields, ...row.own_side, direction: direction === 'payer' ? 'receiver' : 'payer' };
  return fieldRuleHolds(conditions, ours) ? 'ownSide' : null;
}

/** An account number alone is one party's only at one branch. */
const needsBranch = (conditions: FieldConditions): boolean =>
  conditions.account_number !== undefined && conditions.branch === undefined && conditions.document === undefined;

const agrees = ({ conditions, different, branches, newBranches }: Reading): boolean =>
  different === 0 && (!needsBranch(conditions) || [...newBranches].every((branch) => branches.has(branch)));

/** A row some rule held for, with the old rules that could win it. */
interface JudgedRow {
  row: store.ConversionRow;
  held: Candidate[];
}

/** Read every row once, counting in `candidates`. */
async function readRows(db: PoolClient, budgetId: string, candidates: readonly Candidate[]): Promise<JudgedRow[]> {
  const judged: JudgedRow[] = [];
  for (let after = ''; ; ) {
    const rows = await store.listRowsForConversion(db, budgetId, after, PAGE);
    for (const row of rows) {
      const held: Candidate[] = [];
      let taken = false;
      for (const candidate of candidates) {
        const { rule, expr, readings, source } = candidate;
        const before = expr !== null && row.metadata !== null && evaluateMatch(expr, row.metadata);
        const why = before && readings[0] ? excuse(readings[0].conditions, row) : null;
        if (before) {
          candidate.before += 1;
          if (!row.filled) candidate.unfilled += 1;
          if (why && !fieldRuleHolds(readings[0]!.conditions, row.bank_fields)) candidate[why] += 1;
          // On an account's own row its transfer payee was a hint to itself, which no import keeps.
          if (!rule.dead && rule.transfer_account_id !== row.account_id) held.push(candidate);
        }
        for (const reading of readings) {
          const now = fieldRuleHolds(reading.conditions, row.bank_fields);
          if (now) {
            taken = true;
            reading.after += 1;
            (before ? reading.branches : reading.newBranches).add(row.bank_fields.branch);
            if (before) reading.both += 1;
            // Another kind of source than the expression could ask is not the same rows.
            else if (source !== null && row.bank_fields.source !== source) reading.different += 1;
          } else if (before && !why) reading.different += 1;
        }
      }
      if (held.length > 0 || taken) judged.push({ row: { ...row, metadata: null }, held });
    }
    if (rows.length < PAGE) return judged;
    after = rows.at(-1)!.id;
  }
}

/** The order among `metadata` rules was weight, then the longest expression, then age (the order given). */
const oldWinner = (held: readonly Candidate[]): store.MetadataRule | undefined =>
  held.map(({ rule }) => rule).sort((a, b) => b.weight - a.weight || b.condition.length - a.condition.length)[0];

/** `waiting`: rules decided on a later run; the rows they won are not judged now. */
function countWinnerChanges(judged: readonly JudgedRow[], others: readonly store.OtherRule[], converted: readonly store.OtherRule[], waiting: ReadonlySet<string>): number {
  const before = payeeMatcher(others);
  const after = payeeMatcher([...others, ...converted]);
  return judged.filter(({ row, held }) => {
    const facts = { text: row.bank_text ?? '', bank_fields: row.bank_fields };
    const other = before(facts);
    const old = oldWinner(held);
    // At equal weight an expression came before every other rule.
    const winner = old && (!other || old.weight >= other.weight) ? old : other;
    if (!winner || (winner === old && waiting.has(old.id))) return false;
    return after(facts)?.payee_id !== winner.payee_id;
  }).length;
}

/** What a run did or would do, in one line that names nobody. */
export function conversionSummary({ converted, not_converted: refused, waiting, winner_changed: changed, failed }: ConversionResult): string {
  const reasons = new Map<string, number>();
  for (const { reason } of refused) reasons.set(reason!, (reasons.get(reason!) ?? 0) + 1);
  const why = [...reasons].sort(([a, m], [b, n]) => n - m || a.localeCompare(b)).map(([reason, n]) => `${reason} ${n}`);
  return (
    `${converted.length + refused.length + waiting} old rules: ${converted.length} convert, ${refused.length} do not${why.length ? ` (${why.join(', ')})` : ''}, ` +
    `${waiting} wait for their rows; winner_changed ${changed} (stored rows another rule or none would win now); ${failed} budgets failed`
  );
}

/** Decide, and unless `dryRun` write, every old rule of a budget whose import lock the caller holds. */
async function convertBudget(db: PoolClient, budgetId: string, opts: { dryRun: boolean; final: boolean }): Promise<Omit<ConversionResult, 'failed'>> {
  const candidates = (await store.listMetadataRules(db, budgetId)).map(candidateOf);
  const result: Omit<ConversionResult, 'failed'> = { converted: [], not_converted: [], waiting: 0, winner_changed: 0 };
  if (candidates.length === 0) return result;
  const others = await store.listOtherRules(db, budgetId);
  const judged = await readRows(db, budgetId, candidates);
  const convertedRules: store.OtherRule[] = [];
  const waiting = new Set<string>();
  const taken = new Set<string>();

  for (const candidate of candidates) {
    const { rule, before, readings } = candidate;
    const same = readings.filter(agrees);
    let reason = candidate.refused ?? (same.length === 0 ? 'different_rows' : same[0]!.both === 0 ? candidate.needsProof : null);
    // A guessed document that no row proves stays a guess, whatever the reason its rows differ.
    if (reason === 'different_rows' && candidate.needsProof) reason = candidate.needsProof;
    // On an account's transfer payee this is the expected half of its transfers; any other payee would silently lose its rows.
    if (reason === null && candidate.ownSide > 0 && same[0]!.after + candidate.undecided === 0 && rule.transfer_account_id === null) reason = 'own_side';
    if (candidate.refused === null && candidate.unfilled > 0 && !opts.final) {
      waiting.add(rule.id);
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
        const written = await guardRuleWrite(db, () => store.rewriteRule(db, budgetId, rule, chosen!.text));
        if (written.ok && !written.value) {
          waiting.add(rule.id);
          continue;
        }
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
      rows_own_side: candidate.ownSide,
      rows_undecided: candidate.undecided,
    };
    if (chosen) {
      taken.add(chosen.text.toLowerCase());
      if (!rule.dead) convertedRules.push({ payee_id: rule.payee_id, match_type: 'field', condition: chosen.text, weight: rule.weight });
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
  result.waiting = waiting.size;
  result.winner_changed = countWinnerChanges(judged, others, convertedRules, waiting);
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
