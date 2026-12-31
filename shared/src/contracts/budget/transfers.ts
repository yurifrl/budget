/**
 * Transfers between a person's own accounts (budget-mit6): the matcher's
 * suggestions, linking / unlinking pairs and "not a transfer" decisions.
 */
import { z } from '../../zod';

import { defineOperation, EXPOSE_ALL } from '../../operation-contract';
import { budgetId, ruleMatchTypeSchema, idSchema } from './schemas';
import {
  transferAnswerRowsResultSchema,
  transferAssignmentSchema,
  transferAssignmentUndoResultSchema,
  transferAssignResultSchema,
  transferCreatePeersResultSchema,
  transferIdentityApproveResultSchema,
  transferIdentityKindSchema,
  transferLinkResultSchema,
  transferPayeeGroupSchema,
  transferSuggestionSchema,
} from './outputs';

const idList = z.array(idSchema).min(1).max(1000);

/** The most links one budget_transfers_link request takes; a caller with more sends them in chunks. */
export const TRANSFER_LINKS_MAX = 500;

export const transferSuggestionsList = defineOperation({
  name: 'budget_transfer_suggestions_list',
  description:
    'Rows that look like transfers between two of the budget\'s own accounts but were not linked automatically, with the proposed other side(s), why (`basis`) and how sure (`confidence`: sure = one match, choose = several possible, one_side = no matching row). A `refused` basis means the pair breaks an account rule (a card is never the paying side; a checking, savings or cash account pays a card only of its own bank; checking to checking only across banks): never linked automatically, shown for you to confirm, and each candidate\'s `rule` names the rule. `identity_kind` is set when what the bank says about the other party (document, bank, branch, account number) names the account the candidate is in: then the pair may be up to 7 days apart, the rows may already have a category (approving removes it), and each candidate\'s `identity.evidence` says which fields matched or were not sent; at most the 20 closest are listed; approve those with budget_transfers_identity_approve. A candidate with `identity_against` is one that the bank data speaks against; one with `waits` is a pair the app would have linked on its own and holds for the person, with the reason. account_id narrows to suggestions touching that account. `amount` fields are signed milliunits (1/1000 of the currency unit, 12.34 = 12340).',
  input: z.object({ budget_id: budgetId, account_id: idSchema.optional() }),
  output: z.array(transferSuggestionSchema),
  method: 'GET',
  path: '/transfers/suggestions',
  kind: 'read',
  expose: EXPOSE_ALL,
});

export const transfersLink = defineOperation({
  name: 'budget_transfers_link',
  description:
    'Link rows as transfers. Each link names a transaction and either the counterpart transaction (equal and opposite amount, another on-budget account) or an account: the matching row there is linked, or a mirrored row is created when none exists. A row whose bank data names one of the budget\'s accounts (`identity_kind` in budget_transfer_suggestions_list, or no matching row at all) needs its `counterpart_id`: without it, 409 `transfer_named_by_bank`, and no row is created for it. Both legs lose their category and get the "Transfer : <account>" payee. remember_payee also sets an "auto" treat-as-transfer rule on each named transaction\'s payee. Undo with budget_transfers_unlink.',
  input: z.object({
    budget_id: budgetId,
    links: z
      .array(
        // Exactly one of counterpart_id / account_id (400 otherwise).
        z.object({ transaction_id: idSchema, counterpart_id: idSchema.optional(), account_id: idSchema.optional() }),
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
    'Assign rows to an account as transfers, in one step (the Transfers tab\'s "Assign" for a source: the rows of one account and direction whose bank text is the same). Each row is linked to that account: to `counterpart_id` when given (a row of that account with the equal and opposite amount), else to the matching free row there, else a mirrored row is created there. A row whose bank data names one of the budget\'s accounts (`identity_kind` in budget_transfer_suggestions_list, or no matching row at all) needs its `counterpart_id`: without it, 409 `transfer_named_by_bank`, and no row is created for it. With `rule`, the renaming rule is also saved on the account\'s "Transfer : <account>" payee so rows imported from now on with that text are treated as transfers with the account (the rule must match every row\'s bank text: 400 `transfer_rule_mismatch`; another payee holding it: 409 `rename_rule_exists`, nothing written). Everything or nothing. Undo the whole step with budget_transfers_assignment_undo; budget_transfers_assignments_list lists past assignments.',
  input: z.object({
    budget_id: budgetId,
    account_id: idSchema,
    rows: z
      .array(z.object({ transaction_id: idSchema, counterpart_id: idSchema.optional() }))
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

/** The most pairs one budget_transfers_identity_approve request names; a caller with more sends several, each its own step. */
export const TRANSFER_IDENTITY_PAIRS_MAX = 1000;

export const transfersIdentityApprove = defineOperation({
  name: 'budget_transfers_identity_approve',
  description:
    "Approve transfers matched by identity (the entries of budget_transfer_suggestions_list with `identity_kind`), as one step. `pairs` are the ones the person was shown, each a suggestion's `id` with its candidate, all of one `kind`. Every one must still be a `sure` match of that kind: if a single one is not, 409 `transfer_suggestions_changed` and nothing is written. For an entry whose `confidence` is `choose`, send `choice` true with exactly one pair, the candidate the person picked, and that candidate's `identity.kind`; the entry must still be one to choose. Each pair becomes a transfer: both rows lose their category and take the \"Transfer : <account>\" payee. It only links two rows that exist; it never creates one. Nothing else approves these pairs. Undo the whole step with budget_transfers_assignment_undo.",
  input: z.object({
    budget_id: budgetId,
    kind: transferIdentityKindSchema,
    pairs: z
      .array(z.object({ transaction_id: idSchema, counterpart_id: idSchema }))
      .min(1)
      .max(TRANSFER_IDENTITY_PAIRS_MAX),
    choice: z.literal(true).optional(),
  }),
  output: transferIdentityApproveResultSchema,
  method: 'POST',
  path: '/transfers/identity/approve',
  status: 200,
  kind: 'write',
  expose: EXPOSE_ALL,
});

export const transfersPayeesList = defineOperation({
  name: 'budget_transfer_payees_list',
  description:
    "Payees whose waiting rows look like transfers between the budget's own accounts, one card per payee (budget-8l4p). Each card carries the payee's standing answer, its waiting rows (date, account, signed milliunits, bank label), their total, date range, and how many have a sure match, several candidates (ambiguous) or no other side in the budget (unmatched). The Transfers tab is bulk-only: setting the payee's transfer answer links the matches (exactly the `matched` rows; one where the bank data says something else is in `to_check` with the reason in `bank_data`: approve it with budget_transfers_identity_approve or link it by hand), and unmatched rows can be given a created other side.",
  input: z.object({ budget_id: budgetId }),
  output: z.array(transferPayeeGroupSchema),
  method: 'GET',
  path: '/transfers/payees',
  kind: 'read',
  expose: EXPOSE_ALL,
});

export const transfersAnswerRows = defineOperation({
  name: 'budget_transfers_answer_rows',
  description:
    "Answer \"these are transfers\" for exactly these rows (\"Transfer\" on one card of the Transfers tab), and for no other row of their payees. Each row is linked to the row budget_transfer_payees_list gives in `match_transaction_id`, in whichever account it is. A row without one is left alone, and so is one whose `bank_data` is `in_doubt`: approve it with budget_transfers_identity_approve or link it with budget_transfers_link. When two of the rows want the same other side, the first one sent gets it. It never creates a row, saves no rule and does not touch the payees' standing answers (budget_payees_set_answer is the answer for a whole payee). Undo the whole step with budget_transfers_assignment_undo.",
  input: z.object({ budget_id: budgetId, transaction_ids: idList }),
  output: transferAnswerRowsResultSchema,
  method: 'POST',
  path: '/transfers/answer-rows',
  status: 200,
  kind: 'write',
  expose: EXPOSE_ALL,
});

export const transfersCreatePeers = defineOperation({
  name: 'budget_transfers_create_peers',
  description:
    "Create the other side, in one account, for these unmatched rows of one payee (budget-8l4p). Every row must belong to the payee, be waiting as one side of a transfer (no category, not linked, not split), and have NO matching other side in any account (409 `transfer_has_match` otherwise). A row whose bank data names one of the budget's accounts never gets a created side: it is left alone and counted in `skipped`, and the others are done (all skipped: `created` 0, `assignment_id` null, nothing recorded). Each row is linked to a new mirrored row in `account_id`, flagged as a reconciliation transfer, and the whole step is recorded for budget_transfers_assignment_undo (which deletes the created rows). Nothing is created automatically anywhere else.",
  input: z.object({
    budget_id: budgetId,
    payee_id: idSchema,
    account_id: idSchema,
    transaction_ids: idList,
  }),
  output: transferCreatePeersResultSchema,
  method: 'POST',
  path: '/transfers/create-peers',
  status: 200,
  kind: 'write',
  expose: EXPOSE_ALL,
});

export const transfersAssignmentsList = defineOperation({
  name: 'budget_transfers_assignments_list',
  description:
    "Recent steps not undone yet, newest first (at most 50): budget_transfers_assign steps, budget_payees_set_answer steps, budget_transfers_answer_rows steps (listed as assign steps; no account when the rows went to several) and budget_transfers_identity_approve steps. For an assign step: the account the rows went to, the account they are in, the text, how many rows are still linked (what an undo would take back), their total (signed milliunits, 1/1000 of the currency unit) and whether the rule it created is still there. For an answer step: the payee, the answer it applied and how many of its rows still hold it. account_id narrows to assignments touching that account on either side.",
  input: z.object({ budget_id: budgetId, account_id: idSchema.optional() }),
  output: z.array(transferAssignmentSchema),
  method: 'GET',
  path: '/transfers/assignments',
  kind: 'read',
  expose: EXPOSE_ALL,
});

export const transfersAssignmentUndo = defineOperation({
  name: 'budget_transfers_assignment_undo',
  description:
    'Take back one recorded step, in one transaction. An assign step: every row still linked to that account is unlinked (a mirror it created is deleted, a bank row gets its previous payee and category back, balances follow), each row gets back its earlier "not a transfer" decision and import hint, and the renaming rule it created is removed when it is still unchanged. An identity step (budget_transfers_identity_approve): every pair still linked is unlinked, and both rows get back their payee and category. An answer step (budget_payees_set_answer): every row the answer filled and nobody changed since goes back to waiting - a category is cleared, a transfer is unlinked - and the payee keeps its answer. A category answer also puts back what it had replaced: the pairs it took apart are linked again (one with a row whose payee, account, category, amount or transfer was changed since stays apart and is counted in `pairs_left_apart`), and rows that had the category of an earlier answer get it back. Rows changed since are left alone (`skipped`). A step is undone once.',
  input: z.object({ budget_id: budgetId, assignment_id: idSchema }),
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
    'Record a decision about rows the transfer matcher looks at: `dismissed` = not a transfer (never suggested or linked again, by amount or by identity), null = take that back: the row is as it was before, and a pair whose link was undone is still only suggested. There is no "transfer to an account outside the budget": such a row is an ordinary transaction that needs a category, so `outside` is refused.',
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

