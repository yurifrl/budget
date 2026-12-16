/**
 * Transfers between a person's own accounts (budget-mit6): the matcher's
 * suggestions, linking / unlinking pairs, "not a transfer" decisions and the
 * payee "treat as transfer" rule.
 */
import { z } from '../../zod';

import { defineOperation, EXPOSE_ALL } from '../../operation-contract';
import { budgetId, ruleMatchTypeSchema, uuidSchema } from './schemas';
import {
  payeeTransferRuleSchema,
  transferAssignmentSchema,
  transferAssignmentUndoResultSchema,
  transferAssignResultSchema,
  transferLinkResultSchema,
  transferNoMatchPolicies,
  transferRuleModes,
  transferSuggestionSchema,
} from './outputs';

const idList = z.array(uuidSchema).min(1).max(1000);

/** The most links one budget_transfers_link request takes; a caller with more sends them in chunks. */
export const TRANSFER_LINKS_MAX = 500;

export const transferSuggestionsList = defineOperation({
  name: 'budget_transfer_suggestions_list',
  description:
    'Rows that look like transfers between two of the budget\'s own accounts but were not linked automatically, with the proposed other side(s), why (`basis`) and how sure (`confidence`: sure = one match, choose = several possible, one_side = no matching row). A `refused` basis means the pair breaks an account rule (a card is never the paying side; a checking, savings or cash account pays a card only of its own bank; checking to checking only across banks): never linked automatically, shown for you to confirm, and each candidate\'s `rule` names the rule. account_id narrows to suggestions touching that account. `amount` fields are signed milliunits (1/1000 of the currency unit, 12.34 = 12340).',
  input: z.object({ budget_id: budgetId, account_id: uuidSchema.optional() }),
  output: z.array(transferSuggestionSchema),
  method: 'GET',
  path: '/transfers/suggestions',
  kind: 'read',
  expose: EXPOSE_ALL,
});

export const transfersLink = defineOperation({
  name: 'budget_transfers_link',
  description:
    'Link rows as transfers. Each link names a transaction and either the counterpart transaction (equal and opposite amount, another on-budget account) or an account: the matching row there is linked, or a mirrored row is created when none exists. Both legs lose their category and get the "Transfer : <account>" payee. remember_payee also sets an "auto" treat-as-transfer rule on each named transaction\'s payee. Undo with budget_transfers_unlink.',
  input: z.object({
    budget_id: budgetId,
    links: z
      .array(
        // Exactly one of counterpart_id / account_id (400 otherwise).
        z.object({ transaction_id: uuidSchema, counterpart_id: uuidSchema.optional(), account_id: uuidSchema.optional() }),
      )
      .min(1)
      .max(TRANSFER_LINKS_MAX),
    remember_payee: z.boolean().optional(),
  }),
  output: transferLinkResultSchema,
  method: 'POST',
  path: '/transfers/link',
  kind: 'write',
  expose: EXPOSE_ALL,
});

/** The most rows one budget_transfers_assign request takes (a source of a few hundred rows is one request). */
export const TRANSFER_ASSIGN_MAX = 1000;

export const transfersAssign = defineOperation({
  name: 'budget_transfers_assign',
  description:
    'Assign rows to an account as transfers, in one step (the Transfers tab\'s "Assign" for a source: the rows of one account and direction whose bank text is the same). Each row is linked to that account: to `counterpart_id` when given (a row of that account with the equal and opposite amount), else to the matching free row there, else a mirrored row is created there. With `rule`, the renaming rule is also saved on the account\'s "Transfer : <account>" payee so rows imported from now on with that text are treated as transfers with the account (the rule must match every row\'s bank text: 400 `transfer_rule_mismatch`; another payee holding it: 409 `rename_rule_exists`, nothing written). Everything or nothing. Undo the whole step with budget_transfers_assignment_undo; budget_transfers_assignments_list lists past assignments.',
  input: z.object({
    budget_id: budgetId,
    account_id: uuidSchema,
    rows: z
      .array(z.object({ transaction_id: uuidSchema, counterpart_id: uuidSchema.optional() }))
      .min(1)
      .max(TRANSFER_ASSIGN_MAX),
    rule: z.object({ match_type: ruleMatchTypeSchema, condition: z.string().trim().min(1).max(200) }).nullable().optional(),
  }),
  output: transferAssignResultSchema,
  method: 'POST',
  path: '/transfers/assign',
  status: 200,
  kind: 'write',
  expose: EXPOSE_ALL,
});

export const transfersAssignmentsList = defineOperation({
  name: 'budget_transfers_assignments_list',
  description:
    "Recent steps not undone yet, newest first (at most 50): budget_transfers_assign steps and budget_payees_set_answer steps. For an assign step: the account the rows went to, the account they are in, the text, how many rows are still linked (what an undo would take back), their total (signed milliunits, 1/1000 of the currency unit) and whether the rule it created is still there. For an answer step: the payee, the answer it applied and how many of its rows still hold it. account_id narrows to assignments touching that account on either side.",
  input: z.object({ budget_id: budgetId, account_id: uuidSchema.optional() }),
  output: z.array(transferAssignmentSchema),
  method: 'GET',
  path: '/transfers/assignments',
  kind: 'read',
  expose: EXPOSE_ALL,
});

export const transfersAssignmentUndo = defineOperation({
  name: 'budget_transfers_assignment_undo',
  description:
    'Take back one recorded step, in one transaction. An assign step: every row still linked to that account is unlinked (a mirror it created is deleted, a bank row gets its previous payee and category back, balances follow), each row gets back its earlier "not a transfer" decision and import hint, and the renaming rule it created is removed when it is still unchanged. An answer step (budget_payees_set_answer): every row the answer filled and nobody changed since goes back to waiting - a category is cleared, a transfer is unlinked - and the payee keeps its answer. Rows changed since are left alone (`skipped`). A step is undone once.',
  input: z.object({ budget_id: budgetId, assignment_id: uuidSchema }),
  output: transferAssignmentUndoResultSchema,
  method: 'POST',
  path: '/transfers/assignment-undo',
  status: 200,
  kind: 'write',
  expose: EXPOSE_ALL,
});

export const transfersUnlink = defineOperation({
  name: 'budget_transfers_unlink',
  description:
    'Undo transfer links made by the matcher, a payee rule or budget_transfers_link: both legs get back their previous payee and category (a leg the link created is deleted) and are never auto-linked again (they stay suggestions). Ids may name either leg; rows without a recorded link are left alone.',
  input: z.object({ budget_id: budgetId, transaction_ids: idList }),
  output: z.object({ unlinked: z.number().int() }),
  method: 'POST',
  path: '/transfers/unlink',
  kind: 'write',
  expose: EXPOSE_ALL,
});

export const transfersMark = defineOperation({
  name: 'budget_transfers_mark',
  description:
    'Record a decision about rows the transfer matcher looks at: `dismissed` = not a transfer (never suggested or linked again), null = clear the decision. There is no "transfer to an account outside the budget": such a row is an ordinary transaction that needs a category, so `outside` is refused.',
  input: z.object({
    budget_id: budgetId,
    transaction_ids: idList,
    state: z
      .enum(['dismissed'], {
        error: 'must be "dismissed" or null ("outside" was removed: a transfer to an account outside the budget is an ordinary transaction)',
      })
      .nullable(),
  }),
  output: z.object({ updated: z.number().int() }),
  method: 'PUT',
  path: '/transfers/marks',
  kind: 'write',
  expose: EXPOSE_ALL,
});

export const payeesTransferRuleGet = defineOperation({
  name: 'budget_payees_transfer_rule_get',
  description:
    "Released clients only (use budget_payees_list, which carries `answer`). Reads the payee's transfer answer as the old rule: mode `account` when the payee has one (`account_id` = where a missing other side would be created, null when the answer names no account), `never` when it has no answer. `no_match` and `wait_days` keep their stored values and no longer decide anything.",
  input: z.object({ id: uuidSchema, budget_id: budgetId }),
  output: payeeTransferRuleSchema,
  method: 'GET',
  path: '/payees/:id/transfer-rule',
  kind: 'read',
  expose: EXPOSE_ALL,
});

export const payeesSetTransferRule = defineOperation({
  name: 'budget_payees_set_transfer_rule',
  description:
    "Released clients only (use budget_payees_set_answer). Sets the payee's transfer answer: mode `auto` gives it a transfer answer with no account, `account` a transfer answer with `account_id`, `off` and `never` clear the answer. The answer is applied at once to the payee's waiting rows, whichever account holds their other side; `apply_to_past`, `no_match` and `wait_days` are accepted and ignored. Returns the rule as budget_payees_transfer_rule_get reads it, with `linked` = rows this call paired.",
  input: z.object({
    id: uuidSchema,
    budget_id: budgetId,
    mode: z.enum(transferRuleModes),
    account_id: uuidSchema.nullable().optional(),
    no_match: z.enum(transferNoMatchPolicies).optional(),
    wait_days: z.number().int().min(1).max(60).optional(),
    apply_to_past: z.boolean().optional(),
  }),
  output: payeeTransferRuleSchema,
  method: 'PUT',
  path: '/payees/:id/transfer-rule',
  query: ['budget_id'],
  kind: 'write',
  expose: EXPOSE_ALL,
});
