/**
 * Output (response) schemas of the budget operations: the wire rows the API
 * returns. Transcribed from the client's former hand-written types
 * (`client/src/budget/data/rows.ts`), which now derive from these with
 * `z.infer`. Money is integer milliunits (see `MONEY_UNIT_RULE`); dates and
 * timestamps are strings on the wire.
 *
 * Objects are non-strict: a row may carry more columns than declared (most
 * reads are `SELECT *`); a declared field that is missing or mistyped fails
 * the catalog test and, in tests and dev mode, the handler itself.
 */
import { z } from '../../zod';

import { IDENTITY_SOURCES } from '../../domain/account-identity';
import { IDENTITY_MATCH_KINDS } from '../../domain/bank-identity';
import { ruleDirections, ruleSources } from '../../domain/field-rule';
import { conversionReasons } from '../../domain/metadata-rule-conversion';
import { matchTypes } from '../../domain/payees';
import { payeeRuleMatchTypes } from '../../domain/payee-rule-match';
import { bankRecordSchema } from './bank-record';
import { ACCOUNT_TYPES } from './schemas';
import { FREQUENCIES } from './frequencies';
import { idSchema } from '../../id';

const id = idSchema;
const nullableString = z.string().nullable();
/** Integer milliunits. */
const milli = z.number().int();
/** Some bigint/numeric columns arrive as numbers; JSON never carries Date objects. */
const timestamp = z.string();

/** Answer of an operation whose handler returns nothing (HTTP 204). */
export const noContent = z.null().describe('No content (HTTP 204)');

// ---- people -------------------------------------------------------------------

export const personAvatarSchema = z.object({ seed: z.string(), image_version: z.number().nullable() });

/** Who linked a bank / owns a row: the app-wide person reference. */
export const personRefSchema = z.object({
  user_id: id,
  name: nullableString,
  email: nullableString,
  avatar: personAvatarSchema,
});

export const budgetMemberSchema = z.object({
  user_id: id,
  email: nullableString,
  name: nullableString,
  avatar: personAvatarSchema,
  is_owner: z.boolean(),
  is_me: z.boolean(),
  pending: z.boolean(),
});

export const budgetMembersSchema = z.object({ members: z.array(budgetMemberSchema), can_manage: z.boolean() });
export const budgetMembersChangedSchema = z.object({ members: z.array(budgetMemberSchema) });

// ---- budgets ------------------------------------------------------------------

export const dateFormatSchema = z.object({ format: z.string() });

export const currencyFormatSchema = z.object({
  iso_code: z.string(),
  example_format: z.string(),
  decimal_digits: z.number(),
  decimal_separator: z.string(),
  symbol_first: z.boolean(),
  group_separator: z.string(),
  currency_symbol: z.string(),
  display_symbol: z.boolean(),
});

export const budgetRowSchema = z.object({
  id,
  name: z.string(),
  /** Null for active budgets; the archive moment for archived ones. */
  archived_at: timestamp.nullable().optional(),
  /** Selected only by detail reads; the switcher query omits these. */
  date_format: dateFormatSchema.nullable().optional(),
  currency_format: currencyFormatSchema.nullable().optional(),
  last_modified_on: z.string().optional(),
});

/**
 * A budget as `budget_list` returns it: the row plus what a home page needs to
 * split "My budgets" from "Shared with me". These three fields are always
 * present in the list (and only there).
 */
export const budgetListRowSchema = budgetRowSchema.extend({
  /** True when the caller owns the budget ("My budgets"); false = shared with the caller. */
  is_owner: z.boolean(),
  /** The owner (id, display name, email, avatar), for "shared by ...". */
  owner: personRefSchema,
  /** People on the budget, owner included: the same set `budget_members_list` returns (placeholders and pending invitees count). 1 = not shared. */
  member_count: z.number().int().nonnegative(),
});

export const freshStartResultSchema = z.object({ archived: budgetRowSchema, created: budgetRowSchema });
export const budgetDeletedSchema = z.object({ deleted: z.boolean() });
export const revisionSchema = z.object({ revision: z.number() });

// ---- plan structure -------------------------------------------------------------

export const groupRowSchema = z.object({
  id,
  name: z.string(),
  sort_order: z.number(),
  is_credit_card_payments: z.boolean(),
  hidden: z.boolean(),
  internal: z.boolean(),
  deleted: z.boolean(),
  /** Account label (same budget); null = none of the group's own. */
  account_id: id.nullable(),
});

/** YNAB goal type. TB=target balance, TBD=target balance by date, MF=monthly funding, NEED=plan your spending, DEBT=debt payoff. */
export const goalTypeSchema = z.enum(['TB', 'TBD', 'MF', 'NEED', 'DEBT']);

export const categoryRowSchema = z.object({
  id,
  group_id: id,
  name: z.string(),
  sort_order: z.number(),
  note: nullableString,
  hidden: z.boolean(),
  internal: z.boolean(),
  deleted: z.boolean(),
  // YNAB goal model (null goal_type => no goal)
  goal_type: goalTypeSchema.nullable(),
  goal_needs_whole_amount: z.boolean().nullable(),
  goal_day: z.number().nullable(),
  goal_cadence: z.number().nullable(),
  goal_cadence_frequency: z.number().nullable(),
  goal_creation_month: nullableString,
  /** Milliunits. */
  goal_target: milli.nullable(),
  goal_target_date: nullableString,
  goal_snoozed_at: nullableString,
  /** Owning budget member; null = Shared. */
  user_id: id.nullable(),
  /** Bundle the category belongs to (same group); null = not bundled. */
  bundle_id: id.nullable().optional(),
  /** Account label of the category's own (same budget); null = inherit the group's. */
  account_id: id.nullable(),
});

export const bundleRowSchema = z.object({ id, group_id: id, name: z.string() });

export const categoryTargetRowSchema = z.object({
  budget_id: id,
  category_id: id,
  kind: z.enum(['weekly', 'monthly', 'yearly', 'custom']),
  /** Milliunits (the table stores whole cents). */
  amount: milli,
  snooze_month: z.number().nullable(),
  config: z.record(z.string(), z.unknown()),
});

/** One category's note for one month. */
export const categoryNoteRowSchema = z.object({ category_id: id, note: z.string() });

export const monthNoteRowSchema = z.object({
  /** First-of-month date, e.g. "2026-06-01". */
  month: z.string(),
  note: z.string(),
});

export const assignmentRowSchema = z.object({
  /** First-of-month date, e.g. "2026-06-01". */
  month: z.string(),
  category_id: id,
  /** Milliunits. */
  budgeted: milli,
});

// ---- payees -------------------------------------------------------------------

export const payeeRowSchema = z.object({
  id,
  name: z.string(),
  transfer_account_id: id.nullable(),
  deleted: z.boolean(),
});

/** One renaming rule of a payee: imported text matching it is assigned to that payee. */
export const renameRuleSchema = z.object({
  id,
  payee_id: id,
  match_type: z.enum(payeeRuleMatchTypes),
  weight: z.number().int().optional(),
  condition: z.string().describe('Text the rule matches (case-insensitive, surrounding and repeated spaces ignored), or the expression of a `metadata` rule.'),
  field_condition: z
    .string()
    .optional()
    .describe('Present on a field rule only: its conditions as a JSON object text, the form to send back with match_type "field". Such a rule is listed as match_type "metadata" with an equivalent expression in `condition`, because released apps know no "field" type. A `metadata` rule WITHOUT this is an old one that could not be converted: it still works on the stored bank JSON, until that is deleted.'),
  old_condition: z.string().optional().describe('Present on a field rule converted from an old expression: that expression, whose length still decides its order among such rules.'),
  created_at: timestamp,
});

/**
 * What the bank or the statement file said about a row, as field rules match it (shared/src/domain/field-rule.ts): the other
 * party of the payment, then what the bank says about the payment itself. Null = not sent.
 */
export const bankFieldsSchema = z.object({
  source: z.enum(ruleSources).nullable().describe('bank = a connected bank, file = an imported statement, null = typed by a person.'),
  direction: z.enum(ruleDirections).nullable().describe('payer = the other party paid (money in), receiver = it was paid.'),
  name: nullableString,
  document: nullableString.describe('CPF or CNPJ without punctuation, "*" for a position the bank hid.'),
  document_type: z.enum(['cpf', 'cnpj']).nullable(),
  bank_code: nullableString,
  ispb: nullableString,
  branch: nullableString,
  account_number: nullableString,
  category: nullableString,
  operation_type: nullableString,
  payment_method: nullableString,
  merchant_document: nullableString,
  merchant_name: nullableString,
  own_document: nullableString.describe("The document on the budget's own side of the payment."),
});

/** What a field rule, saved or not, holds for among the stored rows. */
export const fieldRuleMatchesSchema = z.object({
  count: z.number().int(),
  /** The newest few. */
  sample: z.array(
    z.object({
      id,
      date: z.string(),
      amount: milli.describe('Signed integer milliunits (negative = outflow).'),
      account_name: z.string(),
      payee_name: nullableString,
      bank_text: nullableString,
      bank_fields: bankFieldsSchema,
    }),
  ),
  takes: z
    .array(z.object({ payee_id: id, payee_name: z.string(), count: z.number().int() }))
    .optional()
    .describe('Of those rows, the ones a rule of another payee wins today and this rule would win once saved, by that payee, most rows first.'),
});

/** An old `metadata` rule that is not a field rule: it works on the stored bank JSON until that is deleted. */
export const unconvertedRuleSchema = z.object({
  rule_id: id,
  payee_id: id,
  payee_name: z.string(),
  condition: z.string().describe('The old expression.'),
  reason: z.enum([...conversionReasons, 'not_checked']).describe('Why it was not converted; not_checked = the worker has not looked at it yet.'),
  rows: z.number().int().nullable().describe('Stored rows the old expression held for when it was checked.'),
});

/** One past transaction a renaming rule would change (preview) or changed (apply). */
export const renameRuleApplyRowSchema = z.object({
  id,
  account_id: id,
  date: z.string(),
  /** Signed integer milliunits (negative = outflow). */
  amount: milli.describe('Signed integer milliunits (negative = outflow).'),
  payee_id: id.nullable().describe('The payee the row has now (null: none).'),
  payee_name: nullableString,
  /** The text the bank sent for the row (never the rewritten import name of a row stored before rules assigned their payee). */
  bank_text: z.string(),
});

/** Rows a rule matches but apply leaves alone, by reason. */
export const renameRuleApplySkippedSchema = z.object({
  /** The person changed the payee, memo, date or amount, or chose the payee in an import screen. */
  edited: z.number().int(),
  /** Already a transfer (linked, or a transfer payee). */
  transfer: z.number().int(),
  reconciled: z.number().int(),
  /** A transfer rule whose hinted account the matcher\'s bank rules would never pair with this row. */
  bank_rules: z.number().int(),
  /** Synced rows whose real bank text is not known (stored before it was recorded): the rule could not be checked against them. */
  unknown_text: z.number().int(),
});

/** GET .../apply-preview: what applying one rule to past transactions would change. */
export const renameRuleApplyPreviewSchema = z.object({
  rule_id: id,
  /** Rows the apply would change (exactly the ones it changes if nothing moves in between). */
  count: z.number().int(),
  /** The newest few of them. */
  sample: z.array(renameRuleApplyRowSchema),
  skipped: renameRuleApplySkippedSchema,
});

/** One row an apply changed, with what it had before and what the apply gave it. */
export const renameRuleAppliedRowSchema = z.object({
  transaction_id: id,
  /** The payee before (null: none). */
  previous_payee_id: id.nullable(),
  /** The payee now. */
  payee_id: id.nullable(),
  /** The transfer hint (an account id) the row had before, or null. */
  previous_hint_account_id: id.nullable(),
  /** The transfer hint the row has now, or null. */
  hint_account_id: id.nullable(),
});

/** POST .../apply: the rows it changed. */
export const renameRuleApplyResultSchema = z.object({
  /** The record of this apply on the server: the only thing `budget_payees_rename_rules_revert` takes. */
  apply_id: id,
  rule_id: id,
  changed: z.number().int(),
  rows: z.array(renameRuleAppliedRowSchema),
  skipped: renameRuleApplySkippedSchema,
});

/** POST .../revert: what was put back. */
export const renameRuleRevertResultSchema = z.object({
  reverted: z.number().int(),
  /** Rows left as they are: changed since the apply (`changed_since`), their old payee is gone (`payee_gone`), the row is gone (`not_found`), or the whole apply was reverted before (`already_reverted`). */
  skipped: z.array(z.object({ transaction_id: id, reason: z.enum(['changed_since', 'payee_gone', 'not_found', 'already_reverted']) })),
});

/**
 * A payee's standing answer (budget-oe8f): the one instruction the person gave
 * about every row of that payee. `category` fills the rows that are waiting for
 * a category with that category. `transfer` says the rows are transfers between
 * the person's own accounts; `account_id` is only where the other side would be
 * created when the person asks for that, and never restricts which row a
 * transfer may pair with. No answer is `null`.
 */
export const payeeAnswerSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('category'),
    /** The category every waiting row of this payee is filled with. */
    category_id: idSchema,
  }),
  z.object({
    kind: z.literal('transfer'),
    /** Only where a missing other side would be created; null = wherever it is found. */
    account_id: idSchema.nullable(),
  }),
]);

/** Why a row the answer could have filled was left alone. */
export const answerSkipSchema = z.object({
  reason: z.enum([
    'set_by_hand',
    'already_answered',
    'no_longer_waiting',
    'not_a_transfer',
    'other_side_gone',
    'not_found',
  ]),
  count: z.number().int(),
});

/** What setting, changing or clearing an answer did (budget-oe8f). */
export const payeeAnswerResultSchema = z.object({
  answer: payeeAnswerSchema.nullable(),
  /** Rows this step filled: categorized, or linked to the other side of their transfer. */
  filled: z.number().int(),
  /** Rows an earlier answer had filled that wait again: this step took that back and gave them nothing. A linked pair is only taken apart by a category answer. */
  reopened: z.number().int(),
  /** Transfer answers only: rows with more than one possible other side, left for the person to choose. */
  ambiguous: z.number().int(),
  /** Transfer answers only: rows whose other side is nowhere in the budget yet. */
  unmatched: z.number().int(),
  /** Rows left as they are, by reason. */
  skipped: z.array(answerSkipSchema),
  /** Rows still waiting above this step's cap; a second call fills the next batch. */
  remaining: z.number().int(),
  /** The recorded step, for undo; null when nothing was applied. */
  assignment_id: id.nullable(),
});

/** GET /payees: the base payee plus visibility, its standing answer and usage stats. */
export const payeeAdminRowSchema = payeeRowSchema.extend({
  consolidated_source: z.enum(['user', 'jev']).nullable().optional(),
  hidden: z.boolean(),
  /** The payee's standing answer (budget-oe8f); null when it has none. */
  answer: payeeAnswerSchema.nullable(),
  /** The payee's own renaming rule: statement text matching this resolves to the payee. */
  rename_match_type: z.enum(matchTypes).nullable(),
  rename_condition: nullableString,
  /** Every renaming rule of the payee, oldest first. The two fields above show its first "is" / "contains" rule. */
  rename_rules: z.array(renameRuleSchema).optional(),
  transaction_count: z.number(),
  last_used_date: nullableString,
  /** Majority category of the payee's last 3 categorized transactions; a hint for the person, never applied by itself. */
  inferred_category_id: id.nullable(),
  inferred_category_name: nullableString,
  /** The account of a transfer payee (`transfer_account_id` set): its current name; null for ordinary payees. */
  transfer_account_name: nullableString.optional(),
});

export const payeeSuggestionSchema = z.object({
  payee_id: id,
  /** The category the payee's next transaction gets: its category answer, when it has one. */
  category_id: id.nullable(),
});

const clearedSchema = z.enum(['cleared', 'uncleared', 'reconciled']);

/** One row of GET /payees/:id/transactions (date DESC, signed milliunits). */
export const payeeTxnRowSchema = z.object({
  id,
  date: z.string(),
  amount: milli,
  memo: nullableString,
  cleared: clearedSchema,
  account_id: id,
  account_name: z.string(),
  category_id: id.nullable(),
  category_name: nullableString,
  payee_id: id,
});

export const payeeTxnPageSchema = z.object({ rows: z.array(payeeTxnRowSchema), total: z.number() });
export const payeeMergedSchema = z.object({ merged_transactions: z.number(), source_deleted: z.boolean() });

/** One payee merged into the kept one: what it was called and how many live rows it had. */
export const payeeMergeSourceSchema = z.object({
  id,
  name: z.string(),
  transaction_count: z.number(),
});

export const payeeMergeAnswerSchema = z.object({
  /** kept: the kept payee's answer won; adopted: only a merged payee had one; none: nobody had one; conflict: two merged payees disagreed (kept the kept payee's, or none). */
  outcome: z.enum(['kept', 'adopted', 'none', 'conflict']),
  answer: payeeAnswerSchema.nullable(),
  conflict: z.boolean(),
});

export const payeeMergeResultSchema = z.object({
  merge_id: id,
  target_id: id,
  target_name: z.string(),
  sources: z.array(payeeMergeSourceSchema),
  merged_transactions: z.number(),
  merged_deleted_transactions: z.number(),
  answer: payeeMergeAnswerSchema,
  rules_created: z.number(),
  rules_moved: z.number(),
  rule_conditions: z.array(z.string()),
});

export const payeeMergeUndoResultSchema = z.object({
  merge_id: id,
  restored_payees: z.number(),
  restored_transactions: z.number(),
  restored_rows: z.number(),
  restored_rules: z.number(),
  skipped: z.array(
    z.object({
      what: z.enum(['payee_name', 'answer', 'rules', 'target_changed']),
      name: z.string(),
    }),
  ),
});

export const payeeMergeHistoryRowSchema = z.object({
  merge_id: id,
  created_at: z.string(),
  target_id: id,
  target_name: z.string(),
  sources: z.array(payeeMergeSourceSchema),
  merged_transactions: z.number(),
});

export const payeeMergeHistorySchema = z.object({ merges: z.array(payeeMergeHistoryRowSchema) });

// ---- accounts -----------------------------------------------------------------

export const accountTypeSchema = z.enum(ACCOUNT_TYPES);

export const accountRowSchema = z.object({
  id,
  name: z.string(),
  type: accountTypeSchema,
  account_group: z.enum(['CASH', 'CREDIT', 'CLOSED']),
  on_budget: z.boolean(),
  closed: z.boolean(),
  note: nullableString,
  /** Milliunits. */
  cleared_balance: milli,
  /** Milliunits. */
  uncleared_balance: milli,
  /**
   * The bank's own figure for the account (milliunits): the cleared balance
   * plus the pending rows the bank has already committed — an installment it
   * billed and a payment it received — leaving out pending single purchases,
   * which its balance does not count. See
   * `api/src/budget/domain/settled-balance.ts`.
   *
   * Present only for an account with a live bank link (`connection_id`).
   * With nothing pending committed it equals `cleared_balance`; it reaches
   * `cleared_balance + uncleared_balance` only when every pending row is
   * committed. Absent means the bank has no figure for the account.
   */
  settled_balance: milli.optional(),
  transfer_payee_id: id.nullable(),
  direct_import_linked: z.boolean(),
  direct_import_in_error: z.boolean(),
  /** Bank link (nullable — the link is a property of the account row). */
  connection_id: id.nullable(),
  external_account_id: nullableString,
  institution: nullableString,
  /** Who linked the bank behind `connection_id` (null when unlinked; list reads only). */
  linked_by: personRefSchema.nullable().optional(),
  /** Person (budget member) the account belongs to; null = Shared. */
  user_id: id.nullable(),
  /**
   * ISO 4217 code; null = the budget's currency (G1). Always sent by this API;
   * optional in the schema so rows built by pre-G1 code and fixtures stay valid.
   */
  currency: nullableString.optional(),
  last_reconciled_at: timestamp.nullable(),
  debt_interest_rates: z.record(z.string(), z.number()).nullable(),
  debt_minimum_payments: z.record(z.string(), z.number()).nullable(),
  debt_escrow_amounts: z.record(z.string(), z.number()).nullable(),
  sort_order: z.number(),
  deleted: z.boolean(),
});

/** Who gave an identity value: 'bank' (sync may replace it) or 'user' (sync must not). */
const identitySource = z.enum(IDENTITY_SOURCES).nullable();

/**
 * Whose account it is and at which bank, in the stored form of
 * `shared/src/domain/bank-identity.ts` ('*' = a position the bank hid). Its own
 * read, never part of `accountRowSchema`: a document number must not ride on
 * every accounts response. A value null with source 'user' was removed by the
 * user and stays removed; null with source null was never known.
 */
export const accountIdentitySchema = z.object({
  /** 11 (cpf) or 14 (cnpj) positions. */
  document: nullableString,
  document_type: z.enum(['cpf', 'cnpj']).nullable(),
  document_source: identitySource,
  /** COMPE, 3 digits. */
  bank_code: nullableString,
  /** 8 digits; the same bank as `bank_code`, so the two share one source. */
  ispb: nullableString,
  bank_source: identitySource,
  /** 4 positions, no check digit. */
  branch: nullableString,
  branch_source: identitySource,
  /** '-' before a known check digit: '10946-6'. */
  account_number: nullableString,
  account_number_source: identitySource,
  holder_name: nullableString,
  holder_name_source: identitySource,
});

// ---- transactions -------------------------------------------------------------

export const flagColorSchema = z.enum(['red', 'orange', 'yellow', 'green', 'blue', 'purple', '']);

export const debtTransactionTypeSchema = z.enum([
  'payment',
  'refund',
  'fee',
  'interest',
  'escrow',
  'balanceAdjustment',
  'credit',
  'charge',
]);

export const subTransactionRowSchema = z.object({
  id,
  transaction_id: id,
  /** Signed milliunits. */
  amount: milli,
  memo: nullableString,
  payee_id: id.nullable(),
  category_id: id.nullable(),
  transfer_account_id: id.nullable(),
  transfer_transaction_id: id.nullable(),
  deleted: z.boolean(),
});

// ---- transfers between own accounts (budget-mit6) ------------------------------

export const transferConfidences = ['sure', 'choose', 'one_side'] as const;
export const transferBases = ['unique', 'ordinal', 'evidence', 'rule', 'ambiguous', 'unmatched', 'refused', 'identity'] as const;
export const transferViolations = ['card_outflow', 'card_payment_other_bank', 'cash_same_bank'] as const;

/**
 * The register's per-row transfer suggestion: `sure` = one proposed other
 * side, `choose` = several possible, `one_side` = looks like a transfer but no
 * matching row (the other account may not be in this budget).
 */
export const transferRowSuggestionSchema = z.object({
  confidence: z.enum(transferConfidences),
  candidate_count: z.number().int(),
  /** The proposed other side when there is exactly one. */
  counterpart_id: id.nullable(),
});

/** One side of a suggested transfer, as the review list shows it. Amount in signed milliunits. */
export const transferLegSchema = z.object({
  transaction_id: id,
  account_id: id,
  account_name: z.string(),
  date: z.string(),
  amount: milli,
  payee_name: nullableString,
  /** The bank's label for the row (Pluggy category, else operation type); null when none. */
  bank_label: nullableString,
  /** Untouched bank row (not edited since import). */
  untouched: z.boolean(),
  /**
   * The text the bank sent for the row, as renaming rules read it (a synced row's provider description, a statement
   * row's import text); null when it is not known. Rows of one account and direction with the same text (case and
   * surrounding spaces ignored) are one source.
   */
  bank_text: nullableString,
  /**
   * The account the row's bank text names: its import hint (a transfer payee's renaming rule won the text at import),
   * else the account whose transfer payee holds the rule that wins the text today; null when none does, and when what the
   * bank says about the other party (its document, bank, branch, account number) rules that account out.
   */
  named_account_id: id.nullable(),
  /** The category the row has now; linking it as a transfer removes it. Only an identity suggestion has such rows. */
  category_id: id.nullable(),
});

/** How well a row's other party fits an account, strongest first: `full` branch + account number; `weak` bank + document; `partial` document + branch + the last visible positions of the account number, the bank not known. */
export const transferIdentityKindSchema = z.enum(IDENTITY_MATCH_KINDS);
/** `not_sent`: nothing proven either way (a side is absent, hidden, or the two cannot be told apart). */
const identityFieldSchema = z.enum(['match', 'not_sent', 'conflict']);

/** What one row of the pair says: its other party, compared field by field with the account the other row is in. */
export const transferIdentityEvidenceSchema = z.object({
  /** The row whose other party was read: the suggestion's row or the candidate. */
  transaction_id: id,
  /** The account it was compared with: the one the other row of the pair is in. */
  account_id: id,
  kind: transferIdentityKindSchema,
  fields: z.object({
    document: identityFieldSchema,
    bank: identityFieldSchema,
    branch: identityFieldSchema,
    account_number: identityFieldSchema,
  }),
  /**
   * Other accounts of the budget the same other party may be: when there are any, the app does not know which one it is. Also
   * accounts whose bank details are missing and that could be the one meant.
   */
  also_fits: z.array(z.object({ account_id: id, account_name: z.string() })),
});

/** What the bank says against a pair: a row's other party is not the account the other row is in. */
export const transferIdentityAgainstSchema = z.object({
  /** The row whose other party was read: the suggestion's row or the candidate. */
  transaction_id: id,
  /** The account it is not: the one the other row of the pair is in. */
  account_id: id,
  /** `conflict` marks what differs; none does when the other party is fully another account, or names one while this one's details are missing, or is a person none of the accounts belongs to. */
  fields: transferIdentityEvidenceSchema.shape.fields,
  /** The accounts it may be instead; empty when it is nobody of the budget. */
  names: z.array(z.object({ account_id: id, account_name: z.string() })),
});

/** One suggestion: the row it is about and its proposed other side(s), closest date first. */
export const transferSuggestionSchema = z.object({
  /** The row the suggestion is about (the outflow of a pair, or the lone row). */
  id,
  confidence: z.enum(transferConfidences),
  /** Why: `unique` only candidate, `ordinal` paired in date order among repeats, `evidence` bank labels, `rule` payee rule, `ambiguous` several candidates, `unmatched` no candidate, `refused` the pair breaks an account rule (never linked on its own; each candidate's `rule` says which), `identity` only what the bank says about the other party pairs them. */
  basis: z.enum(transferBases),
  /**
   * Set when what the bank says about the other party names the other account (a match by identity): the strongest kind among
   * the candidates. Never linked on its own. With `confidence` `sure`, budget_transfers_identity_approve takes it in bulk by
   * kind; with `choose`, the person picks a candidate. Null: a match by amount and date only.
   */
  identity_kind: transferIdentityKindSchema.nullable(),
  leg: transferLegSchema,
  candidates: z.array(
    transferLegSchema.extend({
      days_apart: z.number().int(),
      /** Why this candidate, by identity: one entry per row of the pair that names the other's account. Null: amount and date only. */
      identity: z.object({ kind: transferIdentityKindSchema, evidence: z.array(transferIdentityEvidenceSchema).min(1) }).nullable(),
      /**
       * On a candidate by amount and date, or one that `waits`, that the bank's data speaks against. A lone one is `choose` (unless
       * its basis is `refused`), and is never linked on its own. Confirm it with budget_transfers_link.
       */
      identity_against: z.array(transferIdentityAgainstSchema).min(1).optional(),
      /**
       * Set on the pair the app would link on its own by amount and date or a standing payee answer, and holds for the person
       * because of the bank data; also after the person linked it and took that back. `contradicts` and `names_other` (it names other accounts, this one's details are missing):
       * see `identity_against`; `in_doubt`: another account may be meant too, see `also_fits` in `identity.evidence`;
       * `other_rows`: the bank data also offers `other_rows` for one of the two.
       */
      waits: z
        .object({
          reason: z.enum(['contradicts', 'names_other', 'in_doubt', 'other_rows']),
          /** Empty unless the reason is `other_rows`. */
          other_rows: z.array(z.object({ transaction_id: id, account_id: id, account_name: z.string(), date: z.string() })),
        })
        .optional(),
      /** The account rule this pairing breaks, if any (a match by identity is offered all the same). `card_outflow`: a card is never the paying side; `card_payment_other_bank`: a checking, savings or cash account paying another bank's card; `cash_same_bank`: checking to checking within one bank. */
      rule: z.enum(transferViolations).optional(),
    }),
  ),
});

export const transferLinkResultSchema = z.object({
  /** Every transaction id now linked (both legs of each pair); pass them to unlink to undo. */
  linked: z.array(id),
  rules_created: z.number().int(),
  /**
   * Counterpart links made although they break an account rule (they are still
   * linked): `card_outflow` a card is never the paying side; `card_payment_other_bank`
   * a checking, savings or cash account paid another bank's card; `cash_same_bank` checking to
   * checking within one bank.
   */
  warnings: z.array(
    z.object({ transaction_id: id, counterpart_id: id, rule: z.enum(transferViolations) }),
  ),
});

/** What budget_transfers_identity_approve did. */
export const transferIdentityApproveResultSchema = z.object({
  /** The record budget_transfers_assignment_undo takes back. */
  assignment_id: id,
  /** Pairs linked. */
  approved: z.number().int(),
});

/** What budget_transfers_assign did. */
export const transferAssignResultSchema = z.object({
  /** The record budget_transfers_assignment_undo takes back. */
  assignment_id: id,
  /** Rows assigned (each is now one leg of a transfer with the account). */
  linked: z.number().int(),
  /** Of those, linked to a row already in the account. */
  matched: z.number().int(),
  /** Of those, linked to a mirrored row created in the account (no row was there). */
  mirrors: z.number().int(),
  /** The renaming rule remembered on the account's transfer payee; null when none was asked for. */
  rule_id: id.nullable(),
  /** False when the transfer payee already held that rule (undo leaves it). */
  rule_created: z.boolean(),
});

/** One recorded step the person can take back: an assign step, or an answer step (budget-oe8f). */
export const transferAssignmentSchema = z.object({
  id,
  created_at: timestamp,
  /** `assign` = rows assigned to an account, `answer` = a payee's standing answer applied, `identity` = pairs matched by identity approved. */
  kind: z.enum(['assign', 'answer', 'identity']),
  /** Identity step: the kind of the pairs approved, `mixed` when they were of several. Null for the other steps. */
  identity_kind: z.enum([...IDENTITY_MATCH_KINDS, 'mixed']).nullable(),
  /** Assign step: the account the rows were assigned to. Answer step: the account of a transfer answer, when it names one. Identity step: the account the money went to, null when the pairs went to several. */
  account_id: id.nullable(),
  account_name: nullableString,
  /** Answer step: the payee whose answer this was. */
  payee_id: id.nullable(),
  payee_name: nullableString,
  /** Answer step with a category answer: the category it filled the rows with. */
  category_id: id.nullable(),
  category_name: nullableString,
  /** The account the rows are in (the first row's, when they came from several). */
  source_account_id: id.nullable(),
  source_account_name: nullableString,
  /** The rule remembered (its text), else the first row's bank text or payee. */
  text: nullableString,
  /** Rows the step changed. */
  rows: z.number().int(),
  /** Of those, still holding what the step did (what an undo would take back). */
  still_linked: z.number().int(),
  /** Total of the rows still holding it, signed milliunits (from the source account's side). */
  amount: milli,
  /** The renaming rule it created is still there (an undo removes it). */
  rule_kept: z.boolean(),
});

export const transferAssignmentUndoResultSchema = z.object({
  /** Rows taken back: unlinked, or a category answer's category cleared. */
  unlinked: z.number().int(),
  /** Rows changed since the step (unlinked, moved, categorized by hand): left as they are. */
  skipped: z.number().int(),
  rule_removed: z.boolean(),
  /** Pairs a category answer had taken apart that stay apart: one of their rows was changed since. */
  pairs_left_apart: z.number().int(),
});

/** One waiting row on the Transfers tab's payee card (budget-8l4p). */
export const transferPayeeRowSchema = z.object({
  transaction_id: id,
  account_id: id,
  account_name: z.string(),
  date: z.string(),
  /** Signed milliunits (outflow negative). */
  amount: milli,
  /** The bank's label for the row (its category / operation type), when there is one. */
  bank_label: nullableString,
  /** A transfer answer on this payee, set now, links this row: exactly these rows, no others (its `filled`). */
  matched: z.boolean(),
  /** `matched` only, else null: the row the answer links this one to. An API from before it sends none. */
  match_transaction_id: id.nullable().optional(),
  /** Candidate other sides the matcher found: 0 = none, 1 = the sure match, more = ambiguous. */
  candidate_count: z.number().int().min(0),
  /**
   * The budget_transfer_suggestions_list entry (its `id`) that offers this row by identity, null when none does. Set for a
   * `matched` row too: the pair is in both places, and linking it in one removes it from the other.
   */
  identity_suggestion_id: id.nullable(),
  /**
   * The budget's accounts this row's own bank data may name, whether or not one has a matching row; empty when none.
   * budget_transfers_create_peers skips a row exactly when this is not empty.
   */
  bank_names: z.array(z.object({ account_id: id, account_name: z.string() })),
  /**
   * What the bank's own data says about the answer for this row; null when it says nothing. Giving the answer links the row
   * (`matched`) with `confirms`, the bank data offers this same pair as a sure match, and `in_doubt`, it offers this same pair
   * and no other row, but another account could be meant too (`also_fits`), or it names only other accounts (`also_fits`, with
   * `identity_against`) and the details of this one are missing. It leaves the row alone with the others:
   * `other_pair`, the bank data pairs this row, or the one the answer would take, with another one; `choose`, it offers several
   * rows, or a pair in doubt that the answer does not take; `contradicts`, it rules out the account of the row the answer would
   * take, or of every row suggested for it (`identity_against`); `offered`, it found a pair the answer does not take.
   */
  bank_data: z.enum(['confirms', 'in_doubt', 'other_pair', 'choose', 'contradicts', 'offered']).nullable(),
  /** `in_doubt` only, else empty: the accounts it may also be, as in the suggestion's evidence (`also_fits`, or the `names` of `identity_against`). */
  also_fits: z.array(z.object({ account_id: id, account_name: z.string() })),
  /** `contradicts`, or an `in_doubt` whose bank data names only other accounts: what speaks against it, as on the suggestion's candidates; of every row suggested, or else of the row the answer would take. */
  identity_against: z.array(transferIdentityAgainstSchema).min(1).optional(),
  /** The bank's text for the row, when it is known. */
  bank_text: nullableString,
  /** What a field rule can ask about the row; the page groups rows by it. */
  bank_fields: bankFieldsSchema,
  /** The other party's document is that of one of the budget's own accounts, so it does not say which account. An API from before it sends none. */
  other_party_is_own: z.boolean().optional(),
  /** The row's original data as stored fields. An API from before it sends none. */
  bank_record: bankRecordSchema.optional(),
  /** The same as the JSON it came as, for installed apps until that is dropped (budget-wsl8), then null: new code reads `bank_record`. */
  metadata: z.record(z.string(), z.unknown()).nullable(),
});

/** One payee card on the Transfers tab: the payee's waiting rows that look like transfers (budget-8l4p). */
export const transferPayeeGroupSchema = z.object({
  payee_id: id,
  payee_name: z.string(),
  /** The payee's standing answer (budget-oe8f); null when it has none. */
  answer: payeeAnswerSchema.nullable(),
  rows: z.array(transferPayeeRowSchema),
  /** Sum of the rows' signed amounts, milliunits. */
  total: milli,
  first_date: z.string(),
  last_date: z.string(),
  /** Rows a transfer answer set now links; equals the `filled` it returns. */
  matched: z.number().int(),
  /** Rows with several possible other sides. */
  ambiguous: z.number().int(),
  /** Rows with no other side in the budget (what "Create the other side" acts on). */
  unmatched: z.number().int(),
  /** Rows the answer leaves alone because of the bank data (`bank_data` set, not `matched`); each is counted above too. */
  to_check: z.number().int(),
  /**
   * Rows of this payee name a counterparty that two rows name, whether they are here or were linked, marked "not a transfer" or
   * categorized: then the page answers for the rows of a card, never for the payee. An API from before it sends none: read that as true.
   */
  has_counterparties: z.boolean().optional(),
  /** The account an AI transfer suggestion names for these rows, when it names one (budget-8l4p); null otherwise. */
  suggested_account_id: id.nullable(),
});

/** What budget_transfers_answer_rows did. */
export const transferAnswerRowsResultSchema = z.object({
  /** The recorded step budget_transfers_assignment_undo takes back; null when nothing was linked. */
  assignment_id: id.nullable(),
  /** Rows sent that are linked now by this step (a pair with both sides sent counts two). */
  linked: z.number().int(),
  /** Rows sent that were left alone. With `linked`, every row sent. */
  left: z.number().int(),
});

/** What budget_transfers_create_peers did. */
export const transferCreatePeersResultSchema = z.object({
  /** The recorded step budget_transfers_assignment_undo takes back; null when nothing was created. */
  assignment_id: id.nullable(),
  /** Rows for which the other side was created and linked. */
  created: z.number().int(),
  /** Rows left alone because their bank data names one of the budget's accounts (`bank_names`). With `created`, every row sent. */
  skipped: z.number().int(),
});

export const transactionRowSchema = z.object({
  counterparty_document_key:z.string().optional(),
  counterparty_account_key:z.string().optional(),
  counterparty_document_suffix:z.string().optional(),
  counterparty_account_suffix:z.string().optional(),
  counterparty_name:nullableString.optional(),
  counterparty_key:z.string().optional(),
  /** The row's id; a derived upcoming installment's is `installment:<source id>:<number>` (see `installment`). */
  id: z.union([id, z.string().regex(/^installment:/)]),
  account_id: id,
  date: z.string(),
  /** Signed milliunits (outflow negative, inflow positive). */
  amount: milli,
  payee_id: id.nullable(),
  /** Name of `payee_id` (list reads; includes transfer payees, which GET /payees omits). */
  payee_name: nullableString.optional(),
  category_id: id.nullable(),
  memo: nullableString,
  cleared: clearedSchema,
  approved: z.boolean(),
  flag_color: flagColorSchema.nullable(),
  flag_name: nullableString,
  transfer_account_id: id.nullable(),
  transfer_transaction_id: id.nullable(),
  matched_transaction_id: id.nullable(),
  import_id: nullableString,
  import_payee_name: nullableString,
  import_payee_name_original: nullableString,
  debt_transaction_type: debtTransactionTypeSchema.nullable(),
  /** App-side recurrence extra (not a YNAB Transaction field). */
  repeat: z.string(),
  /** Rule this row belongs to (materialized occurrence or attached anchor). */
  repeat_rule_id: id.nullable(),
  /** The occurrence's effective date (may differ from `date` for month-last-day rules). */
  occurrence_date: nullableString,
  /** Split legs; empty when the transaction is not split (list reads only). */
  subtransactions: z.array(subTransactionRowSchema).optional(),
  /** Materialized future occurrence of a repeat rule, or a derived upcoming card installment (see `installment`). */
  upcoming: z.boolean(),
  deleted: z.boolean(),
  /** True when the row was created as the other side of a transfer at a person's explicit request (budget-8l4p). */
  reconciliation_transfer: z.boolean(),
  /**
   * List reads only, on derived rows: a card installment the bank has not
   * billed yet (installment `number` of `total` of a purchase whose earlier
   * installment was imported). Computed at read time, never stored: `id` is
   * `installment:<source transaction id>:<number>` and is not addressable by
   * any other operation; `upcoming` is true, so it counts in no balance and
   * no budget activity. Absent on stored rows.
   */
  installment: z.object({ number: z.number().int(), total: z.number().int() }).optional(),
  /** List reads only: the transfer matcher thinks this row is one leg of a transfer between own accounts (null = no). */
  transfer_suggestion: transferRowSuggestionSchema.nullable().optional(),
  /**
   * List reads only: a row of a "treat as transfer" payee with no linked other
   * side yet: `waiting` = its other side has not arrived (counts as a transfer:
   * no category, no budget effect). Null otherwise. There is no "outside the
   * budget" state (budget-dt00): such a row is an ordinary transaction.
   */
  transfer_pending: z.enum(['waiting']).nullable().optional(),
  /** List reads only: who linked this transfer leg (`auto` matcher, `rule` payee rule, `user`); null when unknown or not linked. */
  transfer_link_method: z.enum(['auto', 'rule', 'user']).nullable().optional(),
});

/** A split leg on the detail read, with its category's name. */
export const transactionDetailSubSchema = subTransactionRowSchema.extend({ category_name: nullableString });

/** One transaction on the detail read: the register row plus the names of what it points at. */
export const transactionDetailSchema = transactionRowSchema.extend({
  /** `YYYY-MM-DD`. */
  date: z.string(),
  payee_name: nullableString,
  category_name: nullableString,
  account_name: z.string(),
  subtransactions: z.array(transactionDetailSubSchema),
});

/**
 * Sync state of a bank-imported row: `imported` = the bank sync keeps it up to
 * date; `edited` = the person changed it, so the sync leaves it alone (the
 * shadow row is blocked).
 */
export const transactionImportStateSchema = z.enum(['imported', 'edited']);

/** What the bank sent for one imported transaction. */
export const transactionImportSchema = z.object({
  /** Aggregator that imported the row (e.g. `pluggy`). */
  provider: z.string(),
  /** The provider's own id for the transaction (`import_id` is `<provider>:` + this). */
  bank_transaction_id: z.string(),
  /** Bank connection of the row's account; null once the account was unlinked. */
  connection_id: id.nullable(),
  /** Institution name stored on the account; null when unknown or unlinked. */
  bank_name: nullableString,
  state: transactionImportStateSchema,
  /** The engine-owned fields as last written by the sync, amount in signed milliunits. */
  last_synced_payload: z.object({ date: nullableString, amount: milli.nullable(), memo: nullableString, payee: nullableString }),
  /** The provider's object as last received, for installed apps until it is dropped (budget-wsl8), then null: new code reads `bank_record`. */
  raw: z.record(z.string(), z.unknown()).nullable(),
  /** When the bank last sent the row (ISO timestamp); null when nothing it sent is stored. */
  raw_received_at: timestamp.nullable(),
  /** Last time the sync changed the shadow row (ISO timestamp). */
  updated_at: timestamp,
});

/** Answer of the transaction detail read: the row and, for bank-imported rows, its import record. */
export const transactionDetailsSchema = z.object({
  transaction: transactionDetailSchema,
  /** What the bank or the file sent, as stored fields. An API from before it sends none. */
  bank_record: bankRecordSchema.optional(),
  /** Null for a row entered by hand (or from a file import). */
  import: transactionImportSchema.nullable(),
});

export const bulkImportResultSchema = z.object({ imported: z.number(), duplicates: z.number() });

export const repeatRuleRowSchema = z.object({
  id,
  account_id: id,
  payee_id: id.nullable(),
  category_id: id.nullable(),
  memo: nullableString,
  /** Signed milliunits (outflow negative). */
  amount: milli,
  frequency: z.enum(FREQUENCIES),
  next_due_date: z.string(),
  month_last_day: z.boolean(),
  deleted: z.boolean(),
});

export const repeatGenerateResultSchema = z.object({ flipped: z.number(), created: z.number() });

// ---- restore / export ------------------------------------------------------------

export const restoreCountsSchema = z.object({
  groups: z.number(),
  categories: z.number(),
  accounts: z.number(),
  transactions: z.number(),
  assignments: z.number(),
  /** Restored transactions whose category had no match in the budget (register-only restore); 0 otherwise. */
  uncategorized: z.number().optional(),
});

const exportTxn = z.object({
  accountIndex: z.number(),
  date: z.string(),
  payee: z.string(),
  categoryIndex: z.number().nullable(),
  memo: z.string(),
  outflow: milli,
  inflow: milli,
  cleared: clearedSchema,
  flag: z.string(),
  transferPeerIndex: z.number().nullable(),
  /** A row created as the other side of a transfer at a person's request (budget-8l4p); absent in older backups. */
  reconciliationTransfer: z.boolean().optional(),
});

/** GET /budgets/export: the restore document (format 2, milliunits) plus the extra sections. */
export const budgetExportSchema = z.object({
  format_version: z.literal(2),
  budget: z.object({ name: z.string(), archived: z.boolean() }),
  groups: z.array(z.string()),
  /** Indexes into `groups` that are the card-payment group (restore's `cardPaymentGroupIndexes`). */
  cardPaymentGroupIndexes: z.array(z.number()),
  /** Account label per group (index into `accounts`); same order as `groups`. */
  groupAccounts: z.array(z.number().nullable()),
  categories: z.array(
    z.object({
      groupIndex: z.number(),
      name: z.string(),
      hidden: z.boolean(),
      userId: id.nullable(),
      bundleIndex: z.number().nullable(),
      /** Account label of the category's own (index into `accounts`); null = inherit. */
      accountIndex: z.number().nullable(),
    }),
  ),
  bundles: z.array(z.object({ groupIndex: z.number(), name: z.string() })),
  accounts: z.array(
    z.object({
      name: z.string(),
      userId: id.nullable(),
      currency: nullableString,
      type: accountTypeSchema,
      note: nullableString,
      /** Null when nothing is known about the account's holder and bank. */
      identity: accountIdentitySchema.nullable(),
    }),
  ),
  transactions: z.array(exportTxn),
  assignments: z.array(z.object({ categoryIndex: z.number(), month: z.string(), budgeted: milli })),
  payees: z.array(z.string()),
  category_targets: z.array(
    z.object({ categoryIndex: z.number(), kind: z.string(), amount: milli, config: z.unknown() }),
  ),
  category_notes: z.array(z.object({ categoryIndex: z.number(), month: z.string(), note: z.string() })),
  month_notes: z.array(z.object({ month: z.string(), note: z.string() })),
  repeat_rules: z.array(
    z.object({
      accountIndex: z.number(),
      categoryIndex: z.number().nullable(),
      payee: z.string(),
      memo: z.string(),
      amount: milli,
      frequency: z.string(),
      next_due_date: z.string(),
      month_last_day: z.boolean(),
    }),
  ),
  splits: z.array(
    z.object({ transactionIndex: z.number(), amount: milli, memo: z.string(), categoryIndex: z.number().nullable() }),
  ),
});

// ---- potential duplicates (budget-slqx) -----------------------------------------

/** One side of a potential duplicate pair: signed milliunits, dates YYYY-MM-DD. */
export const duplicateSideSchema = z.object({
  transaction_id: id,
  date: z.string(),
  amount: milli,
  payee_id: id.nullable(),
  payee_name: nullableString,
  /** The bank text of the row; null when unknown (a row that is not from the bank has none). */
  bank_text: nullableString,
});

/** One side of a transfer that is not from the bank, next to a real imported row of the same account that looks like the same money. */
export const duplicatePairSchema = z.object({
  /** Where the `reconciliation` row comes from: the app created it as the other side of a transfer, or a person entered it by hand. */
  source: z.enum(['created', 'by_hand']),
  /** The account both rows are in. */
  account_id: id,
  account_name: z.string(),
  /** The row that is not from the bank. */
  reconciliation: duplicateSideSchema,
  bank: duplicateSideSchema,
  /** Whole days between the two dates (0 when same day). */
  days_apart: z.number().int(),
  /** The account of the transfer's other side (the peer account of `reconciliation`). */
  other_account_id: id.nullable(),
  other_account_name: nullableString,
  /** The transfer's other side is not there yet: after "keep the bank row" that row waits for the other account. */
  other_side_waits: z.boolean(),
  /** The category "keep the bank row" takes off that row, because a transfer inside the budget has none; null when it takes none. */
  loses_category_id: id.nullable(),
  /** Both rows have a memo, and not the same one: "keep the bank row" keeps the bank row's. Where that has none it gets the other's. */
  loses_memo: z.boolean(),
});

/** A complete transfer: its money-out and money-in rows, dates YYYY-MM-DD. */
const transferRowsSchema = z.object({
  out_transaction_id: id,
  out_date: z.string(),
  in_transaction_id: id,
  in_date: z.string(),
});

/** A transfer entered by hand next to the same transfer from the bank (both of its rows imported and linked): the money counts twice. */
export const doubleTransferSchema = z.object({
  /** The account the money left, and the one it arrived in; the same for both transfers. */
  from_account_id: id,
  from_account_name: z.string(),
  to_account_id: id,
  to_account_name: z.string(),
  /** Positive milliunits: what left the one account and arrived in the other. */
  amount: milli,
  by_hand: transferRowsSchema,
  bank: transferRowsSchema,
  /** The category of a row entered by hand that "keep the bank transfer" loses, because the bank row has another one or is split; else null. */
  loses_category_id: id.nullable(),
  /** On one side both rows have a memo, and not the same one: "keep the bank transfer" keeps the bank row's. A bank row without one gets the other's. */
  loses_memo: z.boolean(),
});

/** The recorded step a keep/dismiss returned, for budget_duplicates_undo. */
export const duplicateStepResultSchema = z.object({ step_id: id });

/** What budget_duplicates_undo did. `reason` when it did nothing: taken back before, or a row was edited, deleted, linked or unlinked since. */
export const duplicateUndoResultSchema = z.object({
  undone: z.boolean(),
  reason: z.enum(['already_undone', 'changed']).nullable(),
});
