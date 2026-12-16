/**
 * Writing renaming rules (the checks every writer makes): the payee screen's add / edit, and a transfer assignment
 * remembering its rule on an account's transfer payee (budget-dldp). SQL is in ../store/rename-rules.ts.
 */
import type { Queryable } from '../../core/db';
import { HttpError } from '../../core/validate';
import { MIN_RULE_PATTERN_LENGTH } from '@shared/domain/payees';
import * as rulesStore from '../store/rename-rules';
import type { RenameRuleRow } from '../store/rename-rules';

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
  if (opts.enforceMinLength && matchType !== 'is' && text.length < MIN_RULE_PATTERN_LENGTH) {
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

/** A unique violation on the exact rule index (two writers raced past the check): the same 409. */
export async function ruleWrite<T>(db: Queryable, budgetId: string, matchType: string, condition: string, write: () => Promise<T>): Promise<T> {
  const done = await rulesStore.guardRuleWrite(db, write);
  if (done.ok) return done.value;
  const holder = await rulesStore.findRuleHolder(db, budgetId, matchType, condition.trim(), null);
  throw new HttpError(409, 'Another payee already has that renaming rule.', 'rename_rule_exists', { name: holder?.payee_name ?? '' });
}

/**
 * Add a rule to a live payee (the caller checked it is one), with the checks above: 400 too short, 409 when another rule
 * of the budget already says the same. Returns the new rule.
 */
export async function addRenameRule(db: Queryable, budgetId: string, payeeId: string, matchType: string, condition: string): Promise<RenameRuleRow> {
  await rulesStore.adoptColumnRule(db, budgetId, payeeId);
  await assertRuleAllowed(db, budgetId, matchType, condition, null);
  const rule = await ruleWrite(db, budgetId, matchType, condition, () => rulesStore.insertRule(db, budgetId, payeeId, matchType, condition));
  await rulesStore.syncLegacyRuleColumns(db, budgetId, payeeId);
  return rule;
}
