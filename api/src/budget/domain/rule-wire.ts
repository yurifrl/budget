/**
 * Field rules and the apps from before them (budget-xbap). The iOS app 2026.12.28 and older know the match types is, starts_with,
 * ends_with, contains and `metadata` (an expression); their Payees screen fails on any other. So the API lists a field rule as a
 * `metadata` rule whose `condition` spells the conditions as an expression, with the real ones in `field_condition`, and reads such
 * an expression back as the rule it stands for (shared/src/domain/metadata-rule-conversion.ts).
 */
import { fieldRuleHolds, fieldRuleText, parseFieldRule } from '@shared/domain/field-rule';
import { convertMetadataCondition, fieldRuleExpression } from '@shared/domain/metadata-rule-conversion';

import type { Queryable } from '../../core/db';
import { HttpError } from '../../core/validate';
import { listImportedBankFields } from '../store/bank-fields';
import type { RenameRuleRow } from '../store/rename-rules';

/** A rule as the API sends it. */
export type WireRule = RenameRuleRow & { field_condition?: string };

export function ruleToWire(rule: RenameRuleRow): WireRule {
  if (rule.match_type !== 'field') return rule;
  const parsed = parseFieldRule(rule.condition);
  return { ...rule, match_type: 'metadata', condition: parsed.ok ? fieldRuleExpression(parsed.conditions) : rule.condition, field_condition: rule.condition };
}

/**
 * The stored condition of the field rule an expression stands for. null when it says something a field rule cannot, or something
 * nothing proves: plain digits from a file may be a phone number, unless a stored row carries them as a document.
 */
export async function fieldRuleOfExpression(db: Queryable, budgetId: string, expression: string): Promise<string | null> {
  const converted = convertMetadataCondition(expression);
  if (!converted) return null;
  if (converted.maybePhone) {
    const rows = await listImportedBankFields(db, budgetId);
    if (!rows.some((row) => fieldRuleHolds(converted.conditions, row.bank_fields))) return null;
  }
  return fieldRuleText(converted.conditions);
}

/** An app that does not know field rules turns one into a text rule by changing its type and keeping its text. Refused. */
export function refuseRuleTextAsText(condition: string, existing: RenameRuleRow | null): void {
  const kept = existing !== null && (existing.match_type === 'metadata' || existing.match_type === 'field') && existing.condition === condition;
  if (!kept && !convertMetadataCondition(condition) && !parseFieldRule(condition).ok) return;
  throw new HttpError(
    400,
    'This rule reads the bank data, so its condition is not a text to look for. Remove it and add a new rule with the text, or update the app to edit it.',
    'rename_rule_is_field',
  );
}
