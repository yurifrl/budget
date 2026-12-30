/**
 * Turning the stored `metadata` renaming rules into field rules (budget-xbap). The conversion changes no outcome:
 *  1. A rule converts when its expression says what field conditions can say (`convertMetadataCondition`) and the typed columns can
 *     answer it (`typedExpression`), which then hold for every stored row the JSON holds for. A rule no row has met yet converts too:
 *     what is equal in the JSON is equal in the columns. Only a reading that was a guess needs a row to prove it.
 *  2. The columns keep every value as sent, so they hold for no other row either; step 3 checks it.
 *  3. After that every stored row must have the same winning rule as before. The plan is replayed over the rows; a rule that
 *     makes a difference is taken out of it, until there is none (`settle`).
 * A converted rule is still judged by its expression: over the JSON while it is stored, then over the typed columns
 * (shared/src/domain/payee-rule-match.ts). Its field conditions are what a person sees, and what decides once they change them.
 * When those conditions would also fit rows of the other kind of source (an expression over a file's data now also fits a bank
 * row), they are kept to the rule's own source with a `source` condition.
 * Every other rule stays as it was, is recorded with the reason and is listed for its owner. It keeps working on the stored JSON,
 * which cannot be deleted while there is one (budget-wsl8).
 *
 * The worker runs this after the bank columns are filled. It looks only at rules that are still `metadata`, so running it again
 * changes nothing, or converts a rule whose rows have been filled since.
 */
import type { Pool, PoolClient } from 'pg';

import { fieldRuleHolds, fieldRuleText } from '@shared/domain/field-rule';
import { convertMetadataCondition, type ConversionReason, type ConvertedCondition } from '@shared/domain/metadata-rule-conversion';
import { payeeRuleHolds, typedRuleHolds, winningRule } from '@shared/domain/payee-rule-match';
import { typedExpression } from '@shared/domain/typed-expression';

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
  /** Rows its expression holds for over the typed columns; null when they cannot answer it. */
  rows_after: number | null;
}

export interface ConversionResult {
  converted: RuleOutcome[];
  not_converted: RuleOutcome[];
  /** Rules left for the next run: rows they held for do not have their bank columns yet, or a person changed the rule meanwhile. */
  waiting: number;
  /** A check on what was written: stored rows with another winning rule than before, or one more or less. Always 0. */
  winner_changed: number;
  /** Budgets that could not be gone through (a sync held the lock too long, or an error); the next run takes them up. */
  failed: number;
}

const PAGE = 1000;

interface Candidate {
  /** The rule as it is, and what its condition says as fields. */
  rule: store.MetadataRule;
  converted: ConvertedCondition;
  /** Why it can never convert. */
  refused: ConversionReason | null;
  /** Rows its JSON holds for, and its typed form. */
  before: number;
  after: number;
  /** Of `before`: rows that have no typed copy yet, and rows the typed form does not hold for. */
  unfilled: number;
  lost: number;
  /** Of `before`: rows its field conditions fit too, so the values are what the fields say they are. */
  proven: number;
  /** Rows its field conditions read otherwise than its JSON, and rows of the other kind of source they fit. */
  misread: number;
  elsewhere: number;
}

function candidateOf(rule: store.MetadataRule): Candidate {
  const converted = convertMetadataCondition(rule.condition);
  const typed = typedExpression(rule.condition);
  const refused = !converted.ok ? converted.reason : typed.ok ? null : typed.reason;
  return { rule, converted, refused, before: 0, after: 0, unfilled: 0, lost: 0, proven: 0, misread: 0, elsewhere: 0 };
}

/** A row some rule holds for. */
interface JudgedRow {
  /** The rule that decides it now. */
  winner: string | null;
  /** The other rules that hold, the candidates whose JSON holds, and those whose typed form does. */
  rest: store.OtherRule[];
  held: Candidate[];
  typed: Candidate[];
}

const asExpression = ({ rule }: Candidate): store.OtherRule => ({ ...rule, match_type: 'metadata', old_condition: null });

/** Which of these rules wins, the last tie by the order they were made in. */
const winnerOf = (rules: store.OtherRule[]): string | null => winningRule(rules.sort((a, b) => a.seq - b.seq))?.id ?? null;

/** Read every row once, counting in `candidates`. */
async function readRows(db: PoolClient, budgetId: string, candidates: readonly Candidate[], others: readonly store.OtherRule[]): Promise<JudgedRow[]> {
  const judged: JudgedRow[] = [];
  for (let after = ''; ; ) {
    const rows = await store.listRowsForConversion(db, budgetId, after, PAGE);
    for (const row of rows) {
      const facts = { ...row, text: row.bank_text ?? '' };
      const held: Candidate[] = [];
      const typed: Candidate[] = [];
      for (const candidate of candidates) {
        const { rule, converted } = candidate;
        const [before, after] = [payeeRuleHolds(asExpression(candidate), facts), typedRuleHolds(asExpression(candidate), facts)];
        if (before) candidate.before += 1;
        if (after) candidate.after += 1;
        if (before && !row.filled) candidate.unfilled += 1;
        if (before && !after) candidate.lost += 1;
        if (converted.ok) {
          const fits = fieldRuleHolds(converted.conditions, row.bank_fields);
          if (fits !== before) candidate.misread += 1;
          if (fits && before) candidate.proven += 1;
          if (fits && converted.source !== null && row.bank_fields.source !== converted.source) candidate.elsewhere += 1;
        }
        if (before && !rule.dead) held.push(candidate);
        if (after && !rule.dead) typed.push(candidate);
      }
      if (held.length + typed.length === 0) continue;
      const rest = others.filter((rule) => payeeRuleHolds(rule, facts));
      judged.push({ winner: winnerOf([...rest, ...held.map(asExpression)]), rest, held, typed });
    }
    if (rows.length < PAGE) return judged;
    after = rows.at(-1)!.id;
  }
}

/** The field rule each converting rule becomes, by the rule's id. */
type Plan = ReadonlyMap<string, store.OtherRule>;

const winnerUnder = (plan: Plan, { rest, held, typed }: JudgedRow): string | null =>
  winnerOf([
    ...rest,
    ...held.filter(({ rule }) => !plan.has(rule.id)).map(asExpression),
    ...typed.flatMap(({ rule }) => plan.get(rule.id) ?? []),
  ]);

const changedRows = (judged: readonly JudgedRow[], plan: Plan): JudgedRow[] => judged.filter((row) => winnerUnder(plan, row) !== row.winner);

/** The rules of the plan to blame for a row it changes: the one that takes it, else the one that loses it, else all that touch it. */
function blamed(plan: Plan, row: JudgedRow): string[] {
  const now = winnerUnder(plan, row);
  for (const id of [now, row.winner]) if (id !== null && plan.has(id)) return [id];
  return [...row.held, ...row.typed].map(({ rule }) => rule.id).filter((id) => plan.has(id));
}

/** Take rules out of the plan until no stored row has another winner than now. `make` plans without the refused ones. */
function settle(judged: readonly JudgedRow[], make: (refused: ReadonlySet<string>) => Plan): { plan: Plan; refused: ReadonlySet<string> } {
  const refused = new Set<string>();
  for (;;) {
    const plan = make(refused);
    const changed = changedRows(judged, plan);
    if (changed.length === 0) return { plan, refused };
    for (const id of changed.flatMap((row) => blamed(plan, row))) refused.add(id);
  }
}

/** What a run did or would do, in one line that names nobody. */
export function conversionSummary({ converted, not_converted: refused, waiting, winner_changed: changed, failed }: ConversionResult): string {
  const reasons = new Map<string, number>();
  for (const { reason } of refused) reasons.set(reason!, (reasons.get(reason!) ?? 0) + 1);
  const why = [...reasons].sort(([a, m], [b, n]) => n - m || a.localeCompare(b)).map(([reason, n]) => `${reason} ${n}`);
  return (
    `${converted.length + refused.length + waiting} old rules: ${converted.length} convert, ${refused.length} do not${why.length ? ` (${why.join(', ')})` : ''}, ` +
    `${waiting} wait for their rows; ${refused.length + waiting} stay expressions, and converted ones are judged by theirs; winner_changed ${changed} (stored rows another rule or none would win now; must be 0); ${failed} budgets failed`
  );
}

/** Why a rule cannot convert whatever the others do, or the field rule it can become. */
function readingOf({ rule, converted, refused, before, lost, proven, misread, elsewhere }: Candidate): store.OtherRule | ConversionReason {
  if (!converted.ok || refused) return refused!;
  const { needsProof, source, conditions, spelled } = converted;
  if (lost > 0) return needsProof ?? 'different_rows';
  // Digits that no row has where a document is read.
  if (needsProof === 'maybe_phone' && proven === 0) return needsProof;
  // An account read out of a text: what a person sees as fields must be what the text said.
  if (needsProof === 'different_rows' && misread > 0) return needsProof;
  // A field rule spelled as an expression holds for no JSON, so nothing says which of the two was meant.
  if (before === 0 && (needsProof !== null || spelled)) return 'not_proven';
  const condition = fieldRuleText(elsewhere > 0 && source ? { ...conditions, source } : conditions);
  return { ...rule, match_type: 'field', condition, old_condition: rule.condition };
}

/** Decide, and unless `dryRun` write, every old rule of a budget whose import lock the caller holds. */
async function convertBudget(db: PoolClient, budgetId: string, opts: { dryRun: boolean; final: boolean }): Promise<Omit<ConversionResult, 'failed'>> {
  const candidates = (await store.listMetadataRules(db, budgetId)).map(candidateOf);
  const result: Omit<ConversionResult, 'failed'> = { converted: [], not_converted: [], waiting: 0, winner_changed: 0 };
  if (candidates.length === 0) return result;
  const judged = await readRows(db, budgetId, candidates, await store.listOtherRules(db, budgetId));

  const reasons = new Map<string, ConversionReason>();
  const waiting = new Set<string>();
  const able: store.OtherRule[] = [];
  /** Who has a field rule already, by its text. */
  const holders = new Map<string, string>();
  for (const candidate of candidates) {
    const { id } = candidate.rule;
    const reading = readingOf(candidate);
    if (candidate.refused === null && candidate.unfilled > 0 && !opts.final) waiting.add(id);
    else if (typeof reading === 'string') reasons.set(id, reading);
    else {
      able.push(reading);
      const holder = await findRuleHolder(db, budgetId, 'field', reading.condition, id);
      if (holder) holders.set(reading.condition.toLowerCase(), holder.payee_id);
    }
  }
  const sameRule = (rule: store.OtherRule, holder: string): ConversionReason => (holder === rule.payee_id ? 'same_rule_exists' : 'same_rule_other_payee');
  const taken = new Map<string, ConversionReason>();
  const settled = settle(judged, (refused) => {
    const plan = new Map<string, store.OtherRule>();
    const mine = new Map(holders);
    taken.clear();
    for (const rule of able) {
      if (refused.has(rule.id)) continue;
      const key = rule.condition.toLowerCase();
      const holder = mine.get(key);
      if (holder !== undefined) {
        taken.set(rule.id, sameRule(rule, holder));
        continue;
      }
      mine.set(key, rule.payee_id);
      plan.set(rule.id, rule);
    }
    return plan;
  });
  for (const id of settled.refused) reasons.set(id, 'changes_winner');
  for (const [id, reason] of taken) reasons.set(id, reason);
  const written = new Map(settled.plan);

  for (const candidate of candidates) {
    const { rule, before, after } = candidate;
    if (waiting.has(rule.id)) continue;
    const chosen = written.get(rule.id);
    let reason = chosen ? null : reasons.get(rule.id)!;
    if (chosen && !opts.dryRun) {
      const done = await guardRuleWrite(db, () => store.rewriteRule(db, budgetId, rule, chosen.condition));
      if (!done.ok || !done.value) written.delete(rule.id);
      if (done.ok && !done.value) {
        waiting.add(rule.id);
        continue;
      }
      // Somebody added the same rule meanwhile.
      if (!done.ok) reason = 'same_rule_exists';
    }
    const became = reason === null ? chosen! : null;
    const outcome: RuleOutcome = {
      budget_id: budgetId,
      rule_id: rule.id,
      payee_name: rule.payee_name,
      old_condition: rule.condition,
      new_condition: became?.condition ?? null,
      reason,
      rows_before: before,
      rows_after: typedExpression(rule.condition).ok ? after : null,
    };
    (became ? result.converted : result.not_converted).push(outcome);
    if (opts.dryRun) continue;
    if (became) await store.rewriteUndoRecords(db, budgetId, rule.id, rule.condition, became.condition);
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
  result.winner_changed = changedRows(judged, written).length;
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
