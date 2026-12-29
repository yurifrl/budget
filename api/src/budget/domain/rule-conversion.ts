/**
 * Turning the stored `metadata` renaming rules into field rules (budget-xbap). The conversion changes no outcome:
 *  1. A rule converts when its expression says exactly what field conditions can say (`convertMetadataCondition`) and the field
 *     rule then holds for every stored row the expression held for, at least one. No field is compared letter by letter (case,
 *     spacing, punctuation, masks), so without a row to show it nothing converts (`not_proven`); the next run tries again.
 *  2. It may hold for more rows only when that is the same party in another spelling, another mask, or only in its text:
 *     nothing the bank says tells it from a party the expression held for (`sameParty`).
 *  3. After that every stored row must have the same winning rule as before. The plan is replayed over the rows; a rule that
 *     makes a difference is taken out of it, until there is none (`settle`).
 * The proof is about the fields, which decide once the JSON is deleted (budget-wsl8). Until then a converted rule is still judged by
 * its expression (shared/src/domain/payee-rule-match.ts), so no later row is decided otherwise either.
 * When the plain rule would also take rows of the other kind of source (an expression over a file's data now also fits a bank
 * row), it is kept to its own source with a `source` condition.
 * Every other rule stays as it was, is recorded with the reason and is listed for its owner. It keeps working on the stored JSON,
 * which cannot be deleted while there is one (budget-wsl8).
 *
 * The worker runs this after the bank columns are filled. It looks only at rules that are still `metadata`, so running it again
 * changes nothing, or converts a rule whose rows have been filled since.
 */
import type { Pool, PoolClient } from 'pg';

import { HIDDEN, compareBanks, compareDocuments } from '@shared/domain/bank-identity';
import { fieldRuleHolds, fieldRuleText, type BankFields, type FieldConditions } from '@shared/domain/field-rule';
import { evaluateMatch, parseMatchExpression, type MatchExpr } from '@shared/domain/metadata-match';
import { convertMetadataCondition, type ConversionReason } from '@shared/domain/metadata-rule-conversion';
import { fieldsHold, payeeRuleHolds, winningRule } from '@shared/domain/payee-rule-match';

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
  /** Of `rows_before`, rows a field rule would lose: held through our own side only, and rows whose other party the app cannot tell. */
  rows_own_side: number;
  rows_undecided: number;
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

/** What the bank says about a party, to tell two of them apart. */
type Party = Pick<BankFields, 'source' | 'name' | 'document' | 'document_type' | 'bank_code' | 'ispb' | 'branch' | 'merchant_document' | 'merchant_name'>;

/** One field rule the old expression could become, against every row. */
interface Reading {
  rule: store.OtherRule;
  conditions: FieldConditions;
  /** Rows it holds for, and those of them the expression held for too. */
  after: number;
  both: number;
  /** The parties of the rows both hold for, and of the rows only it holds for, by their JSON. */
  parties: Map<string, Party>;
  gained: Map<string, Party>;
}

/** Why the field rule does not hold for a row the expression held for. */
type Loss = 'own_side' | 'other_party_unknown' | 'different_rows';

interface Candidate {
  rule: store.MetadataRule;
  expr: MatchExpr | null;
  refused: ConversionReason | null;
  needsProof: ConversionReason | null;
  /** The kind of row the expression could hold for; null when both. */
  source: BankFields['source'];
  before: number;
  /** Of `before`: rows that have no typed copy yet, and rows the field rule does not hold for. */
  unfilled: number;
  lost: Record<Loss, number>;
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
    lost: { own_side: 0, other_party_unknown: 0, different_rows: 0 },
    readings: variants.map((conditions) => ({
      rule: { ...rule, match_type: 'field', condition: fieldRuleText(conditions), old_condition: rule.condition },
      conditions,
      after: 0,
      both: 0,
      parties: new Map(),
      gained: new Map(),
    })),
  };
}

function lossOf(conditions: FieldConditions | undefined, { bank_fields: fields, own_side: own }: store.ConversionRow): Loss {
  if (conditions?.direction === undefined || fields.source !== 'bank') return 'different_rows';
  if (own && fieldRuleHolds(conditions, { ...fields, ...own })) return 'own_side';
  return fields.direction === null ? 'other_party_unknown' : 'different_rows';
}

const PARTY_FIELDS = ['source', 'name', 'document', 'document_type', 'bank_code', 'ispb', 'branch', 'merchant_document', 'merchant_name'] as const;
const partyOf = (row: BankFields): Party => Object.fromEntries(PARTY_FIELDS.map((field) => [field, row[field]])) as Party;

const whole = (document: string | null | undefined): boolean => document != null && !document.includes(HIDDEN);
const fold = (name: string | null): string | null => name && name.replace(/\s+/g, ' ').trim().toLowerCase();
const sameName = (a: string | null, b: string | null): boolean => a === null || b === null || fold(a) === fold(b);

/** Does nothing tell the two apart? A bank known for one of them only does. */
function sameParty(conditions: FieldConditions, a: Party, b: Party): boolean {
  const knowsBank = (party: Party) => party.bank_code !== null || party.ispb !== null;
  const bank = compareBanks({ bankCode: a.bank_code, ispb: a.ispb }, { bankCode: b.bank_code, ispb: b.ispb });
  if (knowsBank(a) || knowsBank(b) ? bank !== 'match' : false) return false;
  if (compareDocuments({ document: a.document, documentType: a.document_type }, { document: b.document, documentType: b.document_type }).result === 'conflict') return false;
  if (!sameName(a.name, b.name) || !sameName(a.merchant_name, b.merchant_name)) return false;
  // Every bank numbers its branches' accounts anew.
  return conditions.account_number === undefined || a.branch === b.branch;
}

/** Are the rows the field rule adds of parties the expression held for? */
function gainsAreFine({ conditions, parties, gained }: Reading, source: BankFields['source']): boolean {
  // One whole document is one holder, whatever else differs; an account is not told by its holder's document.
  const byAccount = conditions.account_number !== undefined || conditions.branch !== undefined || conditions.bank !== undefined;
  return [...gained.values()].every((party) => {
    if (source !== null && party.source !== source) return false;
    if (!byAccount && whole(conditions.document) && whole(party.document)) return true;
    if (whole(conditions.merchant_document) && whole(party.merchant_document)) return true;
    return [...parties.values()].some((known) => sameParty(conditions, known, party));
  });
}

/** A row some rule holds for. */
interface JudgedRow {
  /** The rule that decides it now. */
  winner: string | null;
  /** The other rules that hold, the expressions that hold, and the readings that would. */
  rest: store.OtherRule[];
  held: Candidate[];
  read: Reading[];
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
      const read: Reading[] = [];
      for (const candidate of candidates) {
        const { rule, expr, readings } = candidate;
        const before = expr !== null && row.metadata !== null && evaluateMatch(expr, row.metadata);
        if (before) {
          candidate.before += 1;
          if (!row.filled) candidate.unfilled += 1;
          const plain = readings[0];
          if (!plain || !fieldsHold(plain.rule, facts)) candidate.lost[lossOf(plain?.conditions, row)] += 1;
          if (!rule.dead) held.push(candidate);
        }
        for (const reading of readings) {
          if (!fieldsHold(reading.rule, facts)) continue;
          if (!rule.dead) read.push(reading);
          reading.after += 1;
          if (before) reading.both += 1;
          // In the account of its own transfer payee the other party says nothing about whom the rule names.
          if (!fieldRuleHolds(reading.conditions, row.bank_fields)) continue;
          const party = partyOf(row.bank_fields);
          (before ? reading.parties : reading.gained).set(JSON.stringify(party), party);
        }
      }
      if (held.length + read.length === 0) continue;
      const rest = others.filter((rule) => payeeRuleHolds(rule, facts));
      judged.push({ winner: winnerOf([...rest, ...held.map(asExpression)]), rest, held, read });
    }
    if (rows.length < PAGE) return judged;
    after = rows.at(-1)!.id;
  }
}

/** The field rule each converting rule becomes, by the rule's id. */
type Plan = ReadonlyMap<string, Reading>;

const winnerUnder = (plan: Plan, { rest, held, read }: JudgedRow): string | null =>
  winnerOf([
    ...rest,
    ...held.filter(({ rule }) => !plan.has(rule.id)).map(asExpression),
    ...read.filter((reading) => plan.get(reading.rule.id) === reading).map((reading) => reading.rule),
  ]);

const changedRows = (judged: readonly JudgedRow[], plan: Plan): JudgedRow[] => judged.filter((row) => winnerUnder(plan, row) !== row.winner);

/** The rules of the plan to blame for a row it changes: the one that takes it, else the one that loses it, else all that touch it. */
function blamed(plan: Plan, row: JudgedRow): string[] {
  const now = winnerUnder(plan, row);
  for (const id of [now, row.winner]) if (id !== null && plan.has(id)) return [id];
  return [...row.held.map(({ rule }) => rule.id), ...row.read.map(({ rule }) => rule.id)].filter((id) => plan.has(id));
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
    `${waiting} wait for their rows; ${refused.length + waiting} stay expressions, and converted ones are judged by theirs until the bank JSON is deleted; winner_changed ${changed} (stored rows another rule or none would win now; must be 0); ${failed} budgets failed`
  );
}

/** Why a rule cannot convert whatever the others do, or the field rule it can become. */
function readingOf(candidate: Candidate): Reading | ConversionReason {
  const { before, readings, lost, needsProof, refused } = candidate;
  if (refused) return refused;
  const loss = (['own_side', 'other_party_unknown'] as const).find((kind) => lost[kind] > 0);
  if (loss) return loss;
  // Every row it held for is one the field rule holds for: counted, so a loss nobody thought of refuses too.
  const same = readings.find((reading) => reading.both === before && gainsAreFine(reading, candidate.source));
  // A guessed document that no row proves stays a guess, whatever the reason its rows differ.
  if (!same) return needsProof ?? 'different_rows';
  if (before === 0) return needsProof === 'maybe_phone' ? needsProof : 'not_proven';
  return same;
}

/** Decide, and unless `dryRun` write, every old rule of a budget whose import lock the caller holds. */
async function convertBudget(db: PoolClient, budgetId: string, opts: { dryRun: boolean; final: boolean }): Promise<Omit<ConversionResult, 'failed'>> {
  const candidates = (await store.listMetadataRules(db, budgetId)).map(candidateOf);
  const result: Omit<ConversionResult, 'failed'> = { converted: [], not_converted: [], waiting: 0, winner_changed: 0 };
  if (candidates.length === 0) return result;
  const judged = await readRows(db, budgetId, candidates, await store.listOtherRules(db, budgetId));

  const reasons = new Map<string, ConversionReason>();
  const waiting = new Set<string>();
  const able: Reading[] = [];
  /** Who has a field rule already, by its text. */
  const holders = new Map<string, string>();
  for (const candidate of candidates) {
    const { id } = candidate.rule;
    const reading = readingOf(candidate);
    if (candidate.refused === null && candidate.unfilled > 0 && !opts.final) waiting.add(id);
    else if (typeof reading === 'string') reasons.set(id, reading);
    else {
      able.push(reading);
      const holder = await findRuleHolder(db, budgetId, 'field', reading.rule.condition, id);
      if (holder) holders.set(reading.rule.condition.toLowerCase(), holder.payee_id);
    }
  }
  const sameRule = (rule: store.OtherRule, holder: string): ConversionReason => (holder === rule.payee_id ? 'same_rule_exists' : 'same_rule_other_payee');
  const taken = new Map<string, ConversionReason>();
  const settled = settle(judged, (refused) => {
    const plan = new Map<string, Reading>();
    const mine = new Map(holders);
    taken.clear();
    for (const reading of able) {
      const { rule } = reading;
      if (refused.has(rule.id)) continue;
      const key = rule.condition.toLowerCase();
      const holder = mine.get(key);
      if (holder !== undefined) {
        taken.set(rule.id, sameRule(rule, holder));
        continue;
      }
      mine.set(key, rule.payee_id);
      plan.set(rule.id, reading);
    }
    return plan;
  });
  for (const id of settled.refused) reasons.set(id, 'changes_winner');
  for (const [id, reason] of taken) reasons.set(id, reason);
  const written = new Map(settled.plan);

  for (const candidate of candidates) {
    const { rule, before, readings, lost } = candidate;
    if (waiting.has(rule.id)) continue;
    const chosen = written.get(rule.id);
    let reason = chosen ? null : reasons.get(rule.id)!;
    if (chosen && !opts.dryRun) {
      const done = await guardRuleWrite(db, () => store.rewriteRule(db, budgetId, rule, chosen.rule.condition));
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
      new_condition: became?.rule.condition ?? null,
      reason,
      rows_before: before,
      rows_after: became?.after ?? readings[0]?.after ?? null,
      rows_own_side: lost.own_side,
      rows_undecided: lost.other_party_unknown,
    };
    (became ? result.converted : result.not_converted).push(outcome);
    if (opts.dryRun) continue;
    if (became) await store.rewriteUndoRecords(db, budgetId, rule.id, rule.condition, became.rule.condition);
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
