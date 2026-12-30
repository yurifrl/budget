/**
 * Writing renaming rules (the checks every writer makes): the payee screen's add / edit, and a transfer assignment
 * remembering its rule on an account's transfer payee (budget-dldp). SQL is in ../store/rename-rules.ts.
 */
import type { Queryable } from '../../core/db';
import { HttpError } from '../../core/validate';
import { asksOwnDocumentOnly } from '@shared/domain/counterparty';
import { fieldRuleText, parseFieldRule } from '@shared/domain/field-rule';
import type { PayeeRuleMatchType } from '@shared/domain/payee-rule-match';
import { MIN_RULE_PATTERN_LENGTH } from '@shared/domain/payees';
import { listOwnDocuments } from '../store/account-identity';
import * as rulesStore from '../store/rename-rules';
import type { RenameRuleRow } from '../store/rename-rules';
import { fieldRuleOfExpression, refuseRuleTextAsText } from './rule-wire';

/**
 * A rule as it is stored: a field rule in its canonical text, so two spellings are one rule. An old app still sends `metadata`
 * expressions: one that stands for a field rule becomes that rule, any other is refused (400): no new rule reads the JSON. One an
 * old rule still has is that rule (the caller then finds it taken), and one an old rule had that was just removed is put back as it was
 * (`removedId`), whatever kept it from being converted. A text rule on such an expression is refused too. `alias`:
 * the expression the rule is judged by, to keep with it.
 */
export async function ruleToStore(
  db: Queryable,
  budgetId: string,
  matchType: PayeeRuleMatchType,
  condition: string,
  existing: RenameRuleRow | null = null,
): Promise<{ match_type: PayeeRuleMatchType; condition: string; alias?: string; removedId?: string }> {
  if (matchType === 'field') {
    const parsed = parseFieldRule(condition);
    if (!parsed.ok) throw new HttpError(400, `not a field rule: ${parsed.problem.code}`);
    return { match_type: 'field', condition: fieldRuleText(parsed.conditions) };
  }
  if (matchType !== 'metadata') {
    refuseRuleTextAsText(condition.trim(), existing);
    return { match_type: matchType, condition };
  }
  const expression = condition.trim();
  if (await rulesStore.findRuleHolder(db, budgetId, 'metadata', expression, existing?.id ?? null)) return { match_type: 'metadata', condition: expression };
  const removedId = existing === null ? await rulesStore.findRemovedExpression(db, budgetId, expression) : null;
  if (removedId !== null) return { match_type: 'metadata', condition: expression, removedId };
  const rule = await fieldRuleOfExpression(db, budgetId, expression, existing === null);
  if (rule === null) {
    throw new HttpError(
      400,
      'This expression cannot be a rule on the bank data, and new rules can no longer be other expressions. Update the app to write the rule again.',
      'rename_rule_not_convertible',
    );
  }
  return { match_type: 'field', condition: rule.condition, ...(rule.expression === null ? {} : { alias: rule.expression }) };
}

/**
 * A rule being added or changed: a "contains" / "starts with" / "ends with" pattern is at least
 * MIN_RULE_PATTERN_LENGTH long (400; stored shorter ones keep working), and no OTHER rule of the budget
 * already says the same (same match type and pattern, case ignored as matching ignores it: 409
 * naming the holder). A write that leaves the rule's type and text as they are is not asked.
 */
export async function assertRuleAllowed(
  db: Queryable,
  budgetId: string,
  matchType: string,
  condition: string,
  existing: { id: string; match_type: string; condition: string } | null,
  /** The 2-character minimum belongs to the new operations; the released client's single-rule call may still send 1 character. */
  opts: { enforceMinLength: boolean } = { enforceMinLength: true },
): Promise<void> {
  const text = condition.trim();
  if (existing && existing.match_type === matchType && existing.condition.toLowerCase() === text.toLowerCase()) return;
  if (opts.enforceMinLength && matchType !== 'is' && matchType !== 'field' && matchType !== 'metadata' && text.length < MIN_RULE_PATTERN_LENGTH) {
    throw new HttpError(400, `A "${matchType.replace('_', ' ')}" rule needs at least ${MIN_RULE_PATTERN_LENGTH} characters.`, 'rename_rule_too_short', { min: MIN_RULE_PATTERN_LENGTH });
  }
  const holder = await rulesStore.findRuleHolder(db, budgetId, matchType, text, existing?.id ?? null);
  if (!holder) return;
  throw new HttpError(
    409,
    `The payee "${holder.payee_name}" already has that renaming rule. A rule belongs to one payee.`,
    'rename_rule_exists',
    { name: holder.payee_name },
  );
}

/**
 * 400 when a field rule would send every payment naming the budget's own document to one account: the payments between any two
 * of the holder's accounts name it (an old expression that does is judged in the role it names). A rule that is there stays, also
 * through a new weight, and the undo of its removal puts it back.
 */
export async function assertNamesOneAccount(db: Queryable, budgetId: string, payeeId: string, matchType: string, condition: string, existing: RenameRuleRow | null): Promise<void> {
  if (matchType !== 'field' || (existing?.match_type === 'field' && existing.condition === condition)) return;
  const parsed = parseFieldRule(condition);
  if (!parsed.ok || parsed.conditions.document === undefined || !(await rulesStore.isTransferPayee(db, budgetId, payeeId))) return;
  if (!asksOwnDocumentOnly(parsed.conditions, await listOwnDocuments(db, budgetId))) return;
  if (existing === null && (await rulesStore.fieldRuleJustRemoved(db, budgetId, condition))) return;
  throw new HttpError(
    400,
    "This document is on the budget's own accounts, so it does not say which account the money went to. Add the bank, or the branch and account number.",
    'rename_rule_own_document',
  );
}

/** A unique violation on the exact rule index (two writers raced past the check): the same 409. */
export async function ruleWrite<T>(db: Queryable, budgetId: string, matchType: string, condition: string, write: () => Promise<T>): Promise<T> {
  const done = await rulesStore.guardRuleWrite(db, write);
  if (done.ok) return done.value;
  const holder = await rulesStore.findRuleHolder(db, budgetId, matchType, condition.trim(), null);
  throw new HttpError(409, 'Another payee already has that renaming rule.', 'rename_rule_exists', { name: holder?.payee_name ?? '' });
}

/**
 * Add a rule to a live payee (the caller checked it is one), with the checks above: 400 too short or on an own document, 409 when another rule
 * of the budget already says the same. Returns the new rule.
 */
export async function addRenameRule(db: Queryable, budgetId: string, payeeId: string, type: PayeeRuleMatchType, text: string, weight = 0): Promise<rulesStore.RenameRuleWithAlias> {
  const { match_type: matchType, condition, alias, removedId } = await ruleToStore(db, budgetId, type, text);
  await assertRuleAllowed(db, budgetId, matchType, condition, null);
  await assertNamesOneAccount(db, budgetId, payeeId, matchType, condition, null);
  const rule = await ruleWrite(db, budgetId, matchType, condition, () => rulesStore.insertRule(db, budgetId, payeeId, matchType, condition, weight));
  if (alias) await rulesStore.saveRuleAlias(db, budgetId, rule.id, alias, rule.condition);
  if (removedId) await rulesStore.moveRemovedReason(db, budgetId, removedId, rule.id);
  return { ...rule, alias: alias ?? null };
}
