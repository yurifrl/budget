/**
 * Zod schemas shared by the budget operation contracts (and their handlers).
 * Pure: imports zod, the shared validators in core/validate and the pure
 * payee domain only — safe for contracts the app bundle will import.
 */
import { z } from '../../zod';

import { IDENTITY_SOURCES } from '../../domain/account-identity';
import { matchTypes, ruleMatchTypes } from '../../domain/payees';
import { payeeRuleMatchTypes } from '../../domain/payee-rule-match';
import { clearedSchema, currencyCodeSchema, flagSchema, isoDateSchema, milliunitsSchema, monthDateSchema, nonNegativeMilliunitsSchema } from '../../validation';
import { idSchema } from '../../id';
import { FREQUENCIES } from './frequencies';

export { idSchema, monthDateSchema, milliunitsSchema, nonNegativeMilliunitsSchema, isoDateSchema, currencyCodeSchema };

/** Account currency: ISO 4217 code, or null = the budget's currency. */
export const accountCurrencySchema = currencyCodeSchema.nullable();

/** Every budget-scoped endpoint addresses its budget with this key. */
export const budgetId = idSchema;
/** Trimmed 1..120 chars — group/category/payee/budget names. */
export const nameSchema = z.string().trim().min(1).max(120);
/** Freeform note (month/category notes). */
export const noteSchema = z.string().max(10_000);

// ---- transactions ----------------------------------------------------------

export const ONE_WAY_ERROR = 'inflow and outflow cannot both be positive';

/** A transaction moves money one way — inflow XOR outflow. */
export const bothPositive = (t: { inflow: number; outflow: number }) => t.inflow > 0 && t.outflow > 0;

/** One split leg (subtransactions row, syscd-app-rlt). Milliunits, inflow XOR outflow. */
export const subTxnSchema = z.object({
  category_id: idSchema.nullable(),
  memo: z.string().max(500).nullable(),
  outflow: milliunitsSchema,
  inflow: milliunitsSchema,
});
// Empty list is legal: PATCHing `subtransactions: []` un-splits the row.
export const subTxnListSchema = z.array(subTxnSchema).max(100);

export const txnSchema = z.object({
  account_id: idSchema,
  date: isoDateSchema,
  payee: z.string(),
  /**
   * The payee by id (additive). When present it wins over the `payee` text
   * (null = no payee); the text stays supported for older clients. A transfer
   * payee id makes the row a transfer to that payee's account.
   */
  payee_id: idSchema.nullable().optional(),
  category_id: idSchema.nullable(),
  memo: z.string().nullable(),
  /** Milliunits; inflow XOR outflow. */
  outflow: milliunitsSchema,
  inflow: milliunitsSchema,
  cleared: clearedSchema,
  approved: z.boolean(),
  flag: flagSchema,
  repeat: z.string(),
  matched_transaction_id: idSchema.nullable().optional(),
});

/** POST body: a transaction moves money one way — inflow XOR outflow. */
export const createTxnSchema = txnSchema.refine((t) => !bothPositive(t), {
  message: ONE_WAY_ERROR,
  path: ['inflow'],
});

/** PATCH body: any subset of the transaction fields. */
export const patchTxnSchema = txnSchema.partial();

/** Largest statement row metadata a bulk row may carry, as serialized JSON. */
export const MAX_STATEMENT_METADATA_BYTES = 8 * 1024;

/**
 * The original statement row a bulk row came from (the parser's `metadata`): a JSON object of which the known keys are stored
 * as columns (`statement_rows`) and the rest is not kept. Capped at {@link MAX_STATEMENT_METADATA_BYTES} serialized.
 */
export const statementMetadataSchema = z
  .record(z.string(), z.json())
  .refine((m) => new TextEncoder().encode(JSON.stringify(m)).length <= MAX_STATEMENT_METADATA_BYTES, {
    message: `must be at most ${MAX_STATEMENT_METADATA_BYTES} bytes as JSON`,
  })
  .describe('The original statement row (parser metadata): a JSON object, at most 8 KB serialized. Kept: source, line, description, id, card, type, counterparty (name, document, agency, account), and columns as the file line when original_line is not sent. Other keys are not stored.');

/** Longest `original_line` of a bulk row (characters); a sender cuts a longer one. */
export const MAX_ORIGINAL_LINE_LENGTH = 8 * 1024;

/** POST /bulk row — one statement-import line for a single account. */
export const bulkTxnSchema = txnSchema
  .pick({ date: true, payee: true, category_id: true, memo: true, outflow: true, inflow: true })
  .extend({
    /** Deterministic dedupe key (YNAB-style); null rows get one generated. */
    import_id: z.string().min(1).max(200).nullable().optional(),
    import_payee_name: z.string().max(200).optional(),
    import_payee_name_original: z.string().max(200).optional(),
    metadata: statementMetadataSchema.nullable().optional(),
    original_line: z
      .string()
      .max(MAX_ORIGINAL_LINE_LENGTH)
      .nullable()
      .optional()
      .describe('The file line (CSV record or TXT line; a sheet row as tab-separated cells) the row was parsed from.'),
  })
  .refine((t) => !bothPositive(t), { message: ONE_WAY_ERROR, path: ['inflow'] });

// ---- accounts --------------------------------------------------------------

export const ACCOUNT_TYPES = [
  'checking',
  'savings',
  'cash',
  'creditCard',
  'lineOfCredit',
  'otherAsset',
  'otherLiability',
  'mortgage',
  'autoLoan',
  'studentLoan',
  'personalLoan',
  'medicalDebt',
  'otherDebt',
] as const;

export type AccountType = (typeof ACCOUNT_TYPES)[number];

/** Optional person (budget member) the account belongs to; null = Shared. */
export const personSchema = idSchema.nullable().optional();

/**
 * Account label: one account of the same budget, or null for no label of the
 * category's/group's own. Required (but nullable) on the set operations, so
 * `account_id: null` is an explicit clear.
 */
export const accountLabelSchema = idSchema.nullable();

/** Bank link: an existing connection row + one of its upstream accounts. */
export const accountLinkSchema = z.object({
  connectionId: idSchema.nullable(),
  externalAccountId: z.string().min(1).nullable().optional(),
  institution: z.string().max(200).nullable().optional(),
});

// ---- categories ------------------------------------------------------------

export const categoryTargetInputSchema = z
  .object({
    /** Goal amount in milliunits. */
    amount: milliunitsSchema.optional(),
    cadence: z.enum(['weekly', 'monthly', 'yearly', 'custom']).optional(),
    by_date: isoDateSchema.optional(),
    behavior: z.enum(['set-aside', 'refill']).optional(),
  })
  .nullable();

export const categoryMoveSchema = z.object({
  id: idSchema,
  group_id: idSchema,
  sort_order: z.number().int(),
});

// ---- category targets (category_targets table) -------------------------------

const repeatEvery = z.number().int().min(1).max(52).optional();
const dayOfWeek = z.number().int().min(0).max(6).optional();
const fromMonth = z.number().int().min(190001).max(299912).optional();
const monthOfYear = z.number().int().min(1).max(12).optional();
const dayOfMonth = z.number().int().min(1).max(31).optional();
const byDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional();

/**
 * Per-kind config whitelists. Foreign keys are stripped (zod default) so the
 * API cannot be handed cross-kind config — e.g. a weekly target's
 * repeatEvery leaking into a monthly target, where the engine's monthly
 * branch would read it as a repeat count and compute 0.
 */
export const targetConfigSchemas = {
  weekly: z.object({ dayOfWeek, repeatEvery }),
  monthly: z.object({ fromMonth, repeatEvery }),
  yearly: z.object({ monthOfYear, dayOfMonth }),
  custom: z.object({ byDate }),
} as const;

export const targetKindSchema = z.enum(['weekly', 'monthly', 'yearly', 'custom']);
/** MonthKey (YYYYMM) whose need the target skips — "snooze this month". */
export const snoozeMonthSchema = z.number().int().min(190001).max(299912).nullable().optional();

// ---- assignments / plan ------------------------------------------------------

export const assignmentUpdateSchema = z.object({ category_id: idSchema, budgeted: milliunitsSchema });

export const autoAssignRowSchema = z.object({
  category_id: idSchema,
  // Absolute assigned amount in milliunits; auto-assign suggestions are never negative.
  assigned: nonNegativeMilliunitsSchema,
});

// ---- payees ------------------------------------------------------------------

export { matchTypes };
export const matchTypeSchema = z.enum(matchTypes);
/** Every match type of a renaming rule (the single-rule endpoint keeps `matchTypeSchema`). */
export const ruleMatchTypeSchema = z.enum(ruleMatchTypes);
/** Every match type of a payee's rule: the text ones, `field` (fields of the bank data) and the retired `metadata`. */
export const payeeRuleMatchTypeSchema = z.enum(payeeRuleMatchTypes);

// ---- repeat rules -------------------------------------------------------------

export const frequencySchema = z.enum(FREQUENCIES);

// ---- budget restore -------------------------------------------------------------

/**
 * Backup document version: amounts in MILLIUNITS, like the rest of the API.
 * `budget_export` writes it and `budget_restore` requires it.
 */
export const BACKUP_FORMAT_VERSION = 2;
export const backupFormatVersionSchema = z
  .literal(BACKUP_FORMAT_VERSION)
  .describe('Backup format: 2 = amounts in milliunits (what budget_export writes)');

/**
 * Which parts of a backup a restore replaces. `plan` = category groups, bundles,
 * categories and assignments (plus the per-category targets/notes and month
 * notes, which the plan owns); `register` = accounts, payees and transactions
 * (plus scheduled/repeat rows). Absent = both (the original all-or-nothing restore).
 */
export const RESTORE_SECTIONS = ['plan', 'register'] as const;
export type RestoreSection = (typeof RESTORE_SECTIONS)[number];
export const restoreSectionsSchema = z
  .array(z.enum(RESTORE_SECTIONS))
  .min(1)
  .max(2)
  .optional()
  .describe(
    "Sections to replace: 'plan' (groups, categories, assignments) and/or 'register' (accounts, transactions). Default both. Plan only: the register stays and its category links are re-pointed to the restored categories by group+name (unmatched become uncategorized). Register only: the plan stays and transaction categories are matched to existing categories by group+name (unmatched become uncategorized); payload groups/categories are used only for that matching.",
  );

const restoredIdentityText = z.string().max(300).nullable();
const restoredIdentitySource = z.enum(IDENTITY_SOURCES).nullable();

/** `accountIdentitySchema` (./outputs) as a backup carries it; the restore reads the values through the normalizers again. */
const restoredIdentitySchema = z.object({
  document: restoredIdentityText,
  document_source: restoredIdentitySource,
  bank_code: restoredIdentityText,
  ispb: restoredIdentityText,
  bank_source: restoredIdentitySource,
  branch: restoredIdentityText,
  branch_source: restoredIdentitySource,
  account_number: restoredIdentityText,
  account_number_source: restoredIdentitySource,
  holder_name: restoredIdentityText,
  holder_name_source: restoredIdentitySource,
});

export const restorePayloadShape = {
  sections: restoreSectionsSchema,
  format_version: backupFormatVersionSchema,
  groups: z.array(z.string().min(1).max(500)).max(1000),
  /**
   * Indexes into `groups` of the budget's card-payment group
   * (`is_credit_card_payments` + `internal`): where a card's payment category
   * lives, and the only place the plan looks for card links. Absent/null in
   * backups written before this key existed; restore then flags the group the
   * cards' categories name, when that is unambiguous (domain/card-payments.ts).
   */
  cardPaymentGroupIndexes: z.array(z.number().int().min(0).max(999)).max(1000).nullable().optional(),
  /** Account label per group (index into `accounts`); same order as `groups`. */
  groupAccounts: z.array(z.number().int().min(0).max(9999).nullable()).max(1000).optional(),
  categories: z
    .array(
      z.object({
        groupIndex: z.number().int().min(0).max(999),
        name: z.string().min(1).max(500),
        hidden: z.boolean().optional(),
        userId: idSchema.nullable().optional(),
        bundleIndex: z.number().int().min(0).max(9999).nullable().optional(),
        /** Account label of the category's own (index into `accounts`); null = inherit. */
        accountIndex: z.number().int().min(0).max(9999).nullable().optional(),
      }),
    )
    .max(10000),
  bundles: z
    .array(z.object({ groupIndex: z.number().int().min(0).max(999), name: z.string().min(1).max(500) }))
    .max(10000)
    .optional(),
  accounts: z
    .array(
      z.object({
        name: z.string().min(1).max(500),
        userId: idSchema.nullable().optional(),
        /** ISO 4217 code; absent/null = the budget's currency (older backups have no key). */
        currency: currencyCodeSchema.nullable().optional(),
        /**
         * Account type; absent/null = `checking` (older backups carry no type).
         * The card types are what make the restored account a card (CREDIT
         * group), and therefore what gives it a payment envelope.
         */
        type: z.enum(ACCOUNT_TYPES).nullable().optional(),
        note: z.string().max(10_000).nullable().optional(),
        /** Holder and bank with each value's source; absent/null = not known (older backups have no key). */
        identity: restoredIdentitySchema.nullable().optional(),
      }),
    )
    .max(1000),
  transactions: z
    .array(
      z.object({
        accountIndex: z.number().int().min(0).max(9999),
        date: isoDateSchema,
        payee: z.string().max(500),
        categoryIndex: z.number().int().min(0).max(9999).nullable(),
        memo: z.string().max(2000),
        outflow: nonNegativeMilliunitsSchema,
        inflow: nonNegativeMilliunitsSchema,
        cleared: clearedSchema,
        flag: z.string().max(100),
        transferPeerIndex: z.number().int().min(0).max(9999).nullable(),
        reconciliationTransfer: z.boolean().optional(),
      }),
    )
    .max(200000),
  assignments: z
    .array(
      z.object({
        categoryIndex: z.number().int().min(0).max(9999),
        month: monthDateSchema,
        budgeted: milliunitsSchema,
      }),
    )
    .max(500000),
};
