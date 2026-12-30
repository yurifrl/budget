/**
 * Field rules and the apps from before them (budget-xbap). The installed iOS app and a web tab left open know the match types
 * is, starts_with, ends_with, contains and `metadata` (an expression over the bank's JSON); their Payees screen fails on any
 * other. So the API lists a field rule as a `metadata` rule whose `condition` is an equivalent expression, with its real
 * conditions in `field_condition`, and reads that expression back as the rule it stands for.
 *
 * The expression is, in this order:
 *  1. the one the rule was converted from, or was saved as (`rename_rule_conversions`). Such a rule is also judged by it, until the
 *     JSON is deleted (shared/src/domain/payee-rule-match.ts);
 *  2. on an account's transfer payee, the one the old Transfers page builds for the newest row the rule holds for: its "Not a
 *     transfer" removes the rules whose text equals what it builds itself;
 *  3. the conditions spelled as an expression (`fieldRuleExpression`).
 *
 * The second reads the stored JSON: the old page (iOS app 2026.12.28 and older) builds its text from that same JSON, which
 * budget_transfer_payees_list keeps sending for them (../../installed-apps-json.test.ts). It is never used to decide
 * whether a rule holds, and goes away with the JSON (budget-wsl8).
 */
import { fieldRuleHolds, fieldRuleText, parseFieldRule } from '@shared/domain/field-rule';
import { convertMetadataCondition, fieldRuleExpression } from '@shared/domain/metadata-rule-conversion';

import type { Queryable } from '../../core/db';
import { HttpError } from '../../core/validate';
import { listImportedBankFields } from '../store/bank-fields';
import * as rulesStore from '../store/rename-rules';
import type { RenameRuleRow } from '../store/rename-rules';
import { listRowMetadata } from '../store/transfers';

/** A rule as the API sends it. */
export type WireRule = RenameRuleRow & { field_condition?: string; old_condition?: string };

function expressionOf(condition: string): string {
  const parsed = parseFieldRule(condition);
  return parsed.ok ? fieldRuleExpression(parsed.conditions) : condition;
}

/** `alias`: the expression this rule is known as, when it is not spelled from its conditions. */
export function ruleToWire({ alias, ...rule }: RenameRuleRow & { alias?: string | null }): WireRule {
  if (rule.match_type !== 'field') return rule;
  const old = alias ? { old_condition: alias } : {};
  return { ...rule, match_type: 'metadata', condition: alias ?? expressionOf(rule.condition), field_condition: rule.condition, ...old };
}

const text = (value: unknown): string | null => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null);
const record = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

/** The expression the Transfers page before field rules builds from a row's JSON; null when it builds none. */
export function oldTransfersExpression(metadata: unknown, amount: number): string | null {
  const statement = record(record(metadata).counterparty);
  let party = { path: '.counterparty', branch: 'agency', account: 'account', document: 'document' };
  let [branch, account, document] = [text(statement.agency), text(statement.account), text(statement.document)];
  if (!branch && !account && !document) {
    const direction = amount >= 0 ? 'payer' : 'receiver';
    const side = record(record(record(metadata).paymentData)[direction]);
    party = { path: `.paymentData.${direction}`, branch: 'branchNumber', account: 'accountNumber', document: 'documentNumber.value' };
    [branch, account, document] = [text(side.branchNumber), text(side.accountNumber), text(record(side.documentNumber).value)];
  }
  const is = (field: string, value: string) => `${party.path}.${field} == ${JSON.stringify(value)}`;
  if (branch && account) return `${is(party.branch, branch)} and ${is(party.account, account)}`;
  return document && !document.includes('*') ? is(party.document, document) : null;
}

/** The rules of one payee as the API sends them. */
export async function payeeRulesToWire(db: Queryable, budgetId: string, payeeId: string, rules: readonly (RenameRuleRow & { alias?: string | null })[]): Promise<WireRule[]> {
  const unnamed = rules.filter((rule) => rule.match_type === 'field' && !rule.alias);
  if (unnamed.length === 0 || !(await rulesStore.isTransferPayee(db, budgetId, payeeId))) return rules.map(ruleToWire);
  const rows = await listImportedBankFields(db, budgetId);
  const newest = new Map(
    unnamed.flatMap((rule) => {
      const parsed = parseFieldRule(rule.condition);
      const row = parsed.ok && rows.find((candidate) => fieldRuleHolds(parsed.conditions, candidate.bank_fields));
      return row ? [[rule.id, row] as const] : [];
    }),
  );
  const metadata = await listRowMetadata(db, budgetId, [...newest.values()].map((row) => row.id));
  return rules.map((rule) => {
    const row = newest.get(rule.id);
    const listed = row && oldTransfersExpression(metadata.get(row.id), row.amount);
    return listed ? { ...ruleToWire(rule), condition: listed } : ruleToWire(rule);
  });
}

/**
 * The field rule an expression stands for: its stored condition, and the expression the rule is judged by (null: by its fields, as
 * the expression is only how an old app was shown a rule that never was one). null when it says something a field rule cannot, or something
 * nothing proves: plain digits from a file may be a phone number, unless a stored row carries them as a document. `restoring`: it
 * is being added, so a rule just removed under that expression comes before one still there.
 */
export async function fieldRuleOfExpression(db: Queryable, budgetId: string, expression: string, restoring = false): Promise<{ condition: string; expression: string | null } | null> {
  const known = await rulesStore.findRuleByAlias(db, budgetId, expression, restoring);
  if (known !== null) return { condition: known.condition, expression: known.shown_only ? null : expression };
  const converted = convertMetadataCondition(expression);
  if (!converted.ok) return null;
  if (converted.needsProof) {
    if (converted.needsProof !== 'maybe_phone') return null;
    const rows = await listImportedBankFields(db, budgetId);
    if (!rows.some((row) => fieldRuleHolds(converted.conditions, row.bank_fields))) return null;
  }
  return { condition: fieldRuleText(converted.conditions), expression: converted.spelled ? null : expression };
}

/** An app that does not know field rules turns one into a text rule by changing its type and keeping its text. Refused. */
export function refuseRuleTextAsText(condition: string, existing: RenameRuleRow | null): void {
  const kept = existing !== null && (existing.match_type === 'metadata' || existing.match_type === 'field') && existing.condition === condition;
  if (!kept && !convertMetadataCondition(condition).ok && !parseFieldRule(condition).ok) return;
  throw new HttpError(
    400,
    'This rule reads the bank data, so its condition is not a text to look for. Remove it and add a new rule with the text, or update the app to edit it.',
    'rename_rule_is_field',
  );
}
