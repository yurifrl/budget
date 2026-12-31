import { z } from '../../zod';

import { defineOperation, EXPOSE_ALL, EXPOSE_NO_MCP } from '../../operation-contract';
import { budgetId, matchTypeSchema, nameSchema, payeeRuleMatchTypeSchema, idSchema } from './schemas';
import { MAX_FIELD_RULE_LENGTH, parseFieldRule, ruleFields } from '../../domain/field-rule';
import { MAX_TEXT_RULE_LENGTH } from '../../domain/payee-rule-match';
import {
  fieldRuleMatchesSchema,
  noContent,
  payeeAdminRowSchema,
  payeeAnswerResultSchema,
  payeeAnswerSchema,
  payeeMergedSchema,
  payeeMergeHistorySchema,
  payeeMergeResultSchema,
  payeeMergeUndoResultSchema,
  payeeRowSchema,
  payeeTxnPageSchema,
  renameRuleApplyPreviewSchema,
  renameRuleApplyResultSchema,
  renameRuleRevertResultSchema,
  renameRuleSchema,
  unconvertedRuleSchema,
} from './outputs';

const scoped = z.object({ id: idSchema, budget_id: budgetId });

export const payeesList = defineOperation({
  name: 'budget_payees_list',
  description:
    'List payees with transaction counts, last-used date and inferred category. hidden=false lists visible payees only, true hidden only. Each account has one system payee "Transfer : <account>" (transfer_account_id set, transfer_account_name = the account\'s current name): it is listed only with include_transfers=true, and it cannot be renamed, consolidated, hidden or deleted.',
  input: z.object({ budget_id: budgetId, hidden: z.string().optional(), include_transfers: z.string().optional() }),
  output: z.array(payeeAdminRowSchema),
  method: 'GET',
  path: '/payees',
  kind: 'read',
  expose: EXPOSE_ALL,
});

export const payeesCreate = defineOperation({
  name: 'budget_payees_create',
  description: 'Create a payee by the name given (no renaming rule applies: rules are for imported text); an existing name is returned as-is. Give it a standing answer with budget_payees_set_answer.',
  input: z.object({
    budget_id: budgetId,
    name: nameSchema,
    hidden: z.boolean().optional(),
  }),
  output: payeeRowSchema,
  method: 'POST',
  path: '/payees',
  status: 201,
  kind: 'write',
  expose: EXPOSE_ALL,
});

export const payeesTransactions = defineOperation({
  name: 'budget_payees_transactions',
  description: "Paginated ledger of one payee's transactions (limit 1..200, default 50). Returned `amount` is signed integer milliunits (12.34 = 12340).",
  input: z.object({
    id: idSchema,
    budget_id: budgetId,
    limit: z.coerce.number().int().min(1).max(200).default(50),
    offset: z.coerce.number().int().min(0).default(0),
  }),
  output: payeeTxnPageSchema,
  method: 'GET',
  path: '/payees/:id/transactions',
  kind: 'read',
  expose: EXPOSE_ALL,
});

export const payeesRename = defineOperation({
  name: 'budget_payees_rename',
  description: 'Rename a payee.',
  input: scoped.extend({ name: nameSchema }),
  output: noContent,
  method: 'PATCH',
  path: '/payees/:id/name',
  query: ['budget_id'],
  kind: 'write',
  expose: EXPOSE_ALL,
});

export const payeesSetHidden = defineOperation({
  name: 'budget_payees_set_hidden',
  description: 'Hide or show a payee.',
  input: scoped.extend({ hidden: z.boolean() }),
  output: noContent,
  method: 'PATCH',
  path: '/payees/:id/hidden',
  query: ['budget_id'],
  kind: 'write',
  expose: EXPOSE_ALL,
});

export const payeesSetAnswer = defineOperation({
  name: 'budget_payees_set_answer',
  description:
    "Set, change or clear a payee's standing answer: the one instruction that says what every row of this payee is. `{kind:'category', category_id}` fills the payee's rows that are waiting for a category with that category, now and as they arrive. `{kind:'transfer', account_id}` says the rows are transfers between the person's own accounts: each row is paired with the matching row in whichever account holds it, and `account_id` (optional) is only where a missing other side would be created when the person asks. Rows that arrive later are paired too, but a pair the bank data speaks against or leaves in doubt waits for the person. `answer: null` clears it. One transaction: the rows an earlier answer gave a category go back to waiting (pairs it linked are kept, also when the answer is cleared; a category takes them apart, and the payee's outflows in them get that category), the answer is written, and all the rows waiting now are filled in the same step (`remaining` is always 0). A row the person set by hand is never overwritten - it is reported in `skipped` with the reason `set_by_hand`. The step is recorded and can be taken back with budget_transfers_assignment_undo.",
  input: scoped.extend({
    answer: payeeAnswerSchema.nullable(),
  }),
  output: payeeAnswerResultSchema,
  method: 'PUT',
  path: '/payees/:id/answer',
  query: ['budget_id'],
  kind: 'write',
  expose: EXPOSE_ALL,
});

export const payeesDelete = defineOperation({
  name: 'budget_payees_delete',
  description: 'Soft delete a payee. Transactions keep their payee_id. Consolidate payees to move transactions to another payee.',
  input: scoped,
  output: noContent,
  method: 'DELETE',
  path: '/payees/:id',
  query: ['budget_id'],
  kind: 'destructive',
  expose: EXPOSE_ALL,
});

export const payeesMerge = defineOperation({
  name: 'budget_payees_merge',
  description: 'Consolidate a payee into target_id by moving its transactions and retiring the original payee.',
  input: scoped.extend({ target_id: idSchema }),
  output: payeeMergedSchema,
  method: 'POST',
  path: '/payees/:id/merge',
  query: ['budget_id'],
  kind: 'destructive',
  expose: EXPOSE_ALL,
});

export const payeesMergeMany = defineOperation({
  name: 'budget_payees_merge_many',
  description:
    'Consolidate one or more payees (`source_ids`) into a distinct payee (`target_id`) in this budget. Transfer payees and ids outside the budget are rejected. Optional `name` renames the kept payee. Transactions including deleted rows, transfer hints, subtransactions, scheduled and repeating rows, locations and answer steps move together with their sync records. The kept payee retains its standing answer or adopts the only shared source answer. Conflicting answers are reported in `answer.conflict`. Each retired name becomes an exact rule for future imports. Existing rules transfer to the kept payee and duplicates are combined. Categories, memos, dates and cleared state stay unchanged. Retrying a successful request returns the same consolidation record. Use budget_payees_merge_undo to undo it.',
  input: z.object({
    budget_id: budgetId,
    source_ids: z.array(idSchema).min(1).max(500),
    target_id: idSchema,
    name: nameSchema.optional(),
  }),
  output: payeeMergeResultSchema,
  method: 'POST',
  path: '/payees/merge-many',
  kind: 'destructive',
  expose: EXPOSE_ALL,
});

export const payeesMergeUndo = defineOperation({
  name: 'budget_payees_merge_undo',
  description:
    'Undo one payee consolidation by `merge_id` in one transaction. Restore names that are still available, hidden flags, assignments, defaults and rules that still match the saved changes. Later edits are preserved and reported under `skipped`. A repeat undo restores nothing and reports `target_changed`.',
  input: z.object({ budget_id: budgetId, merge_id: idSchema }),
  output: payeeMergeUndoResultSchema,
  method: 'POST',
  path: '/payees/merge-undo',
  kind: 'write',
  expose: EXPOSE_ALL,
});

export const payeesMergeHistory = defineOperation({
  name: 'budget_payees_merge_history',
  description: 'List the payee consolidations that can still be undone in this budget, newest first.',
  input: z.object({ budget_id: budgetId }),
  output: payeeMergeHistorySchema,
  method: 'GET',
  path: '/payees/merge-history',
  kind: 'read',
  expose: EXPOSE_ALL,
});

export const payeesSetRenameRule = defineOperation({
  name: 'budget_payees_set_rename_rule',
  description:
    "Single-rule form kept for released clients: set the payee's first \"is\" / \"contains\" renaming rule (imported text matching the condition is assigned to this payee); empty condition removes that rule. Other rules of the payee are untouched. Use budget_payees_rename_rules_* for several rules and \"starts with\" / \"ends with\".",
  input: scoped.extend({ match_type: matchTypeSchema, condition: z.string().trim().max(200) }),
  output: noContent,
  method: 'PUT',
  path: '/payees/:id/rename-rule',
  query: ['budget_id'],
  kind: 'write',
  expose: EXPOSE_ALL,
});

const ruleScoped = scoped.extend({ rule_id: idSchema });
const ruleBody = {
  weight: z.number().int().min(-1000000).max(1000000).optional(),
  match_type: payeeRuleMatchTypeSchema,
  condition: z.string().trim().min(1).max(MAX_FIELD_RULE_LENGTH),
};

const FIELD_RULE_ERRORS = {
  unreadable: `must be a JSON object with text values and only these fields: ${ruleFields.join(', ')}`,
  empty: 'needs a condition other than direction and source',
  value: 'has a value that is not one the field can have',
  hidden: 'has a value with too many hidden positions to ever match',
};

/**
 * A text rule's pattern is at most {@link MAX_TEXT_RULE_LENGTH} characters; a field rule's condition must say something the
 * bank data can be compared with. An old `metadata` condition is judged by the server (it converts it or refuses it).
 */
function checkRuleCondition(rule: { match_type: string; condition: string }, ctx: z.RefinementCtx): void {
  if (rule.match_type === 'metadata') return;
  if (rule.match_type !== 'field') {
    if (rule.condition.length > MAX_TEXT_RULE_LENGTH) {
      ctx.addIssue({ code: 'custom', path: ['condition'], message: `must be at most ${MAX_TEXT_RULE_LENGTH} characters for a text rule` });
    }
    return;
  }
  const parsed = parseFieldRule(rule.condition);
  if (parsed.ok) return;
  const field = 'field' in parsed.problem ? ` (${parsed.problem.field})` : '';
  ctx.addIssue({ code: 'custom', path: ['condition'], message: FIELD_RULE_ERRORS[parsed.problem.code] + field });
}
export const groupRule = z.object(ruleBody).superRefine(checkRuleCondition);
const FROM_NOW_ON =
  'A rule added, changed or removed applies only to rows imported from then on (bank sync, statement import, register entries): rows already stored keep their payee and import identity, and a later sync or re-import leaves them alone. To apply a rule to past rows on purpose use budget_payees_rename_rules_apply_preview, then budget_payees_rename_rules_apply.';
const RULE_MATCHING =
  'Matching ignores case and surrounding or repeated spaces (accents count). Highest weight wins. When equal-weight rules match one text the most specific wins: is, then starts with / ends with, then contains; then the longest pattern; then the oldest rule.';
const FIELD_RULES =
  'match_type "field": the condition is a JSON object text naming fields of the bank data and the value each must have; all must hold, for example {"document":"54.066.665/0001-27","direction":"payer"}. Fields of the other party of the payment: document (CPF or CNPJ), bank (3-digit code or 8-digit ISPB), branch, account_number, name (whole, case ignored), direction (payer = it paid you, receiver = you paid it). Fields the bank sends about the payment: category, operation_type, payment_method, merchant_document, merchant_name. source is "bank" (connected bank) or "file" (imported statement). direction and source need another field beside them. "*" stands for a hidden position: every position visible on both sides must agree, and at least 6 of a document (of a CNPJ, 6 of its first 8) or 4 of an account number must be visible on both. Fewer document digits need the very same masked text and a rule that also asks for the name, or for branch and account_number. A field the bank did not send never matches. At equal weight a matching field rule beats every text rule. Rules are listed with match_type "metadata" and their real conditions in field_condition, for released apps that know no "field"; send match_type "field" with those conditions to change one. match_type "metadata" (an expression over the raw bank data) is not taken any more: one sent is stored as the field rule it stands for, or refused with 400 `rename_rule_not_convertible`; a text rule on such an expression is refused with 400 `rename_rule_is_field`. On an account\'s transfer payee, a new rule on the document of one of the budget\'s own accounts also needs the bank, or the branch or account number: without them it is refused with 400 `rename_rule_own_document`.';

export const payeesRenameRulesList = defineOperation({
  name: 'budget_payees_rename_rules_list',
  description: `List a payee's renaming rules, oldest first. A rule says "imported payees that <is | contains | starts with | ends with | has these bank fields> condition are renamed to this payee": a matching imported row is assigned to the payee itself and keeps the imported text as its import name. A payee can hold several rules. ${RULE_MATCHING} ${FROM_NOW_ON}`,
  input: scoped,
  output: z.array(renameRuleSchema),
  method: 'GET',
  path: '/payees/:id/rename-rules',
  query: ['budget_id'],
  kind: 'read',
  expose: EXPOSE_ALL,
});

export const payeesRenameRulesAdd = defineOperation({
  name: 'budget_payees_rename_rules_add',
  description: `Add a renaming rule to a payee. A transfer payee ("Transfer : <account>") can hold rules too: a row a rule assigns to it on import or bank sync stays an ordinary uncategorized row with a transfer hint for that account, and a register entry makes the transfer with its mirror. 409 when another payee already holds the same rule. ${RULE_MATCHING} ${FIELD_RULES} ${FROM_NOW_ON}`,
  input: scoped.extend(ruleBody).superRefine(checkRuleCondition),
  output: renameRuleSchema,
  method: 'POST',
  path: '/payees/:id/rename-rules',
  query: ['budget_id'],
  status: 201,
  kind: 'write',
  expose: EXPOSE_ALL,
});

export const payeesRenameRulesUpdate = defineOperation({
  name: 'budget_payees_rename_rules_update',
  description: `Change the match type and condition of one renaming rule of a payee. 404 when the rule is not that payee's, 409 when another rule already has these values. ${FIELD_RULES} ${FROM_NOW_ON}`,
  input: ruleScoped.extend(ruleBody).superRefine(checkRuleCondition),
  output: renameRuleSchema,
  method: 'PUT',
  path: '/payees/:id/rename-rules/:rule_id',
  query: ['budget_id'],
  kind: 'write',
  expose: EXPOSE_ALL,
});

export const payeesRenameRulesRemove = defineOperation({
  name: 'budget_payees_rename_rules_remove',
  description: 'Remove one renaming rule of a payee. Rows already imported keep their payee. ' + FROM_NOW_ON,
  input: ruleScoped,
  output: noContent,
  method: 'DELETE',
  path: '/payees/:id/rename-rules/:rule_id',
  query: ['budget_id'],
  kind: 'destructive',
  expose: EXPOSE_ALL,
});

export const payeesFieldRuleMatches = defineOperation({
  name: 'budget_payees_field_rule_matches',
  description: `Try a field rule before saving it: how many stored bank rows of the budget it holds for, the newest few, and from which other payees it would take rows their rules win today. Writes nothing. weight is the one it would be saved with; rule_id the stored rule it would replace; payee_id the payee it is for. ${FIELD_RULES}`,
  input: z
    .object({ budget_id: budgetId, condition: ruleBody.condition, weight: ruleBody.weight, payee_id: idSchema.optional(), rule_id: idSchema.optional() })
    .superRefine((v, ctx) => checkRuleCondition({ match_type: 'field', condition: v.condition }, ctx)),
  output: fieldRuleMatchesSchema,
  // A POST so that a person's document number is not in a URL, and so not in access logs.
  method: 'POST',
  path: '/payees/field-rule-matches',
  status: 200,
  kind: 'write',
  expose: EXPOSE_NO_MCP,
});

export const payeesUnconvertedRules = defineOperation({
  name: 'budget_payees_unconverted_rules',
  description:
    'List the old "metadata" renaming rules of the budget that could not be turned into field rules, with the reason and how many stored rows each used to match. They still work, on the bank JSON the app keeps for now, and stop when that is deleted: make a field rule in their place (budget_payees_rename_rules_add), then remove them (budget_payees_rename_rules_remove).',
  input: z.object({ budget_id: budgetId }),
  output: z.array(unconvertedRuleSchema),
  method: 'GET',
  path: '/payees/unconverted-rules',
  kind: 'read',
  expose: EXPOSE_ALL,
});

const APPLY_RULES =
  'The rows: live, bank-imported rows of the budget (in open accounts) whose REAL bank text this rule is the winning rule for (same matching order as an import; a synced row\'s text is the one the bank sent, never a rewritten import name; a statement row\'s is its import text), that nobody has edited (the transfer matcher\'s "untouched" notion: payee still as imported; a synced row whose date, amount, memo and payee are still what the last sync wrote; a payee chosen in an import screen counts as edited), that are not transfers already and not reconciled. A synced row whose bank text is not known is left alone and counted in skipped.unknown_text. Rows keep their import id and import text, so a later sync or statement re-import changes and duplicates nothing. Categories are never changed.';

export const payeesRenameRulesApplyPreview = defineOperation({
  name: 'budget_payees_rename_rules_apply_preview',
  description: `Dry run of applying ONE renaming rule to past transactions: how many rows it would change, a sample of the newest (date, amount, current payee, real bank text) and how many matching rows it would leave alone, by reason. Writes nothing. ${APPLY_RULES} For a rule on an account's transfer payee the rows keep an ordinary payee (the text itself, as an import stores it) and get a transfer hint for that account (no mirror rows); rows the matcher's bank rules would never pair with that account are left alone.`,
  input: ruleScoped,
  output: renameRuleApplyPreviewSchema,
  method: 'GET',
  path: '/payees/:id/rename-rules/:rule_id/apply-preview',
  query: ['budget_id'],
  kind: 'read',
  expose: EXPOSE_NO_MCP,
});

export const payeesRenameRulesApply = defineOperation({
  name: 'budget_payees_rename_rules_apply',
  description: `Apply ONE renaming rule to past transactions, in one database transaction: exactly the rows budget_payees_rename_rules_apply_preview counts get this rule's payee. ${APPLY_RULES} The apply is recorded on the server (previous payee and hint of every changed row) and its apply_id is returned; budget_payees_rename_rules_revert takes only that id.`,
  input: ruleScoped,
  output: renameRuleApplyResultSchema,
  method: 'POST',
  path: '/payees/:id/rename-rules/:rule_id/apply',
  query: ['budget_id'],
  kind: 'write',
  expose: EXPOSE_NO_MCP,
});

export const payeesRenameRulesRevert = defineOperation({
  name: 'budget_payees_rename_rules_revert',
  description:
    'Undo a budget_payees_rename_rules_apply by its apply_id, in one transaction: each row of that apply that still has exactly the payee and hint the apply gave it (and is still live, unreconciled, not a transfer, and a synced row\'s shadow is unblocked and agrees) gets its previous payee and hint back; every other row is left as it is and reported in `skipped`. Only the payee and the transfer hint are put back: a category, memo, approval or amount changed after the apply stays as the person left it. An apply can be reverted once (a second revert, even after a later apply touched the same rows, restores nothing: `already_reverted`). Nothing the caller sends names a row, payee or account.',
  input: z.object({ budget_id: budgetId, apply_id: idSchema }),
  output: renameRuleRevertResultSchema,
  method: 'POST',
  path: '/payees/rename-rules-revert',
  status: 200,
  kind: 'write',
  expose: EXPOSE_NO_MCP,
});
