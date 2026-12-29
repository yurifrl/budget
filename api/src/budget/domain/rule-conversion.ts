/**
 * Turning the stored `metadata` renaming rules into field rules (budget-xbap). A rule converts when its expression says exactly
 * what field conditions can say (`convertMetadataCondition`) and it then holds for the same rows of other parties. It never
 * shrinks silently: a row the expression held for and the field rule does not refuses the rule, and only one such row is fine:
 *  - a row OF the account whose transfer payee the rule is on, held through our side. Both rows of a transfer between two connected
 *    accounts carry both parties, so "the receiver is B" also held in B itself, as a hint from B to B, which no import keeps.
 * It may gain a row only when that is the same party in another spelling, another mask, or only in its text: nothing the bank says
 * tells it from a party the expression held for (`sameParty`).
 * When the plain rule would also take rows of the other kind of source (an expression over a file's data now also fits a bank
 * row), it is kept to its own source with a `source` condition.
 * Every other rule stays as it was, is recorded with the reason and is listed for its owner; it never fires.
 *
 * The worker runs this after the bank columns are filled. It looks only at rules that are still `metadata`, so running it again
 * changes nothing, or converts a rule whose rows have been filled since.
 */
import type { Pool, PoolClient } from 'pg';

import { HIDDEN, compareBanks, compareDocuments } from '@shared/domain/bank-identity';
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

/** What the bank says about a party, to tell two of them apart. */
type Party = Pick<BankFields, 'source' | 'name' | 'document' | 'document_type' | 'bank_code' | 'ispb' | 'branch' | 'merchant_document' | 'merchant_name'>;

/** One field rule the old expression could become, against every row. */
interface Reading {
  conditions: FieldConditions;
  /** Rows it holds for, and those of them the expression held for too. */
  after: number;
  both: number;
  /** The parties of the rows both hold for, and of the rows only it holds for, by their JSON. */
  parties: Map<string, Party>;
  gained: Map<string, Party>;
}

/** Why the field rule does not hold for a row the expression held for. */
type Loss = 'hint_to_itself' | 'own_side' | 'other_party_unknown' | 'different_rows';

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
    lost: { hint_to_itself: 0, own_side: 0, other_party_unknown: 0, different_rows: 0 },
    readings: variants.map((conditions) => ({ conditions, after: 0, both: 0, parties: new Map(), gained: new Map() })),
  };
}

function lossOf(rule: store.MetadataRule, conditions: FieldConditions | undefined, row: store.ConversionRow): Loss {
  if (conditions?.direction === undefined || row.bank_fields.source !== 'bank') return 'different_rows';
  const { direction } = row.bank_fields;
  const ours: BankFields = { ...row.bank_fields, ...row.own_side, direction: conditions.direction as BankFields['direction'] };
  if (direction !== conditions.direction && fieldRuleHolds(conditions, ours)) {
    return rule.transfer_account_id === row.account_id ? 'hint_to_itself' : 'own_side';
  }
  return direction === null ? 'other_party_unknown' : 'different_rows';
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
        const { rule, expr, readings } = candidate;
        const before = expr !== null && row.metadata !== null && evaluateMatch(expr, row.metadata);
        if (before) {
          candidate.before += 1;
          if (!row.filled) candidate.unfilled += 1;
          const plain = readings[0]?.conditions;
          if (!plain || !fieldRuleHolds(plain, row.bank_fields)) candidate.lost[lossOf(rule, plain, row)] += 1;
          // On an account's own row its transfer payee was a hint to itself, which no import keeps.
          if (!rule.dead && rule.transfer_account_id !== row.account_id) held.push(candidate);
        }
        for (const reading of readings) {
          if (!fieldRuleHolds(reading.conditions, row.bank_fields)) continue;
          taken = true;
          reading.after += 1;
          if (before) reading.both += 1;
          const party = partyOf(row.bank_fields);
          (before ? reading.parties : reading.gained).set(JSON.stringify(party), party);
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
    const { rule, before, readings, lost } = candidate;
    // Every row it held for is one the field rule holds for, or a hint to itself: counted, so a loss nobody thought of refuses too.
    const same = readings.filter((reading) => reading.both + lost.hint_to_itself === before && gainsAreFine(reading, candidate.source));
    const loss = (['own_side', 'other_party_unknown'] as const).find((kind) => lost[kind] > 0);
    let reason = candidate.refused ?? loss ?? (same.length === 0 ? 'different_rows' : same[0]!.both === 0 ? candidate.needsProof : null);
    // A guessed document that no row proves stays a guess, whatever the reason its rows differ.
    if (reason === 'different_rows' && candidate.needsProof) reason = candidate.needsProof;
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
      rows_own_side: lost.hint_to_itself + lost.own_side,
      rows_undecided: lost.other_party_unknown,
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
