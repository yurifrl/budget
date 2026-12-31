import { z } from '../../zod';
import { MAX_HOLDER_NAME } from '../../domain/bank-identity';

import { defineOperation, EXPOSE_ALL, EXPOSE_NO_MCP } from '../../operation-contract';
import { ACCOUNT_TYPES, accountCurrencySchema, accountLinkSchema, budgetId, isoDateSchema, milliunitsSchema, personSchema, idSchema } from './schemas';
import { accountIdentitySchema, accountRowSchema, noContent } from './outputs';

/** The day of a transaction the server books for the operation, or the day an account is reopened. Only the person's device knows it. */
const bookedOn = isoDateSchema.optional().describe("The person's today (YYYY-MM-DD), for the transaction this books, and for what counts as missed when an account is reopened; omit = today in UTC");

export const accountsList = defineOperation({
  name: 'budget_accounts_list',
  description:
    'List the accounts of a budget with their cleared/uncleared/settled balances in integer MILLIUNITS (1/1000 of the currency unit; 12.34 = 12340) and their currency (ISO 4217 code; null = the budget\'s currency). settled_balance is the figure the bank shows: cleared plus the pending rows the bank already committed (billed installments, received card payments), leaving out pending single purchases.',
  input: z.object({ budget_id: budgetId }),
  output: z.array(accountRowSchema),
  method: 'GET',
  path: '/accounts',
  kind: 'read',
  expose: EXPOSE_ALL,
});

export const accountsCreate = defineOperation({
  name: 'budget_accounts_create',
  description:
    'Create an account. balance is in integer MILLIUNITS (12.34 = 12340); a non-zero value (stated as |balance| for debt types) books a "Starting Balance" transaction. currency: optional ISO 4217 code (omit or null = the budget\'s currency); stored only, no conversion.',
  input: z.object({
    budget_id: budgetId,
    name: z.string().trim().min(1).max(200),
    type: z.enum(ACCOUNT_TYPES),
    on_budget: z.boolean().optional().default(true),
    balance: milliunitsSchema.optional().default(0),
    user_id: personSchema,
    currency: accountCurrencySchema.optional(),
    date: bookedOn,
  }),
  output: accountRowSchema,
  method: 'POST',
  path: '/accounts',
  status: 201,
  kind: 'write',
  expose: EXPOSE_ALL,
});

export const accountsUpdate = defineOperation({
  name: 'budget_accounts_update',
  description:
    'Edit an account: rename, note, close/reopen, override the working balance (working_balance, integer MILLIUNITS, 12.34 = 12340; no transaction is booked, but together with closed: true an adjustment transaction takes the account to it, so send 0 to close an account with money in it), set its currency (ISO 4217 code, or null = the budget\'s currency; stored only, no conversion), or link/unlink a bank connection.',
  input: z.object({
    id: idSchema,
    budget_id: budgetId,
    name: z.string().trim().min(1).max(200).optional(),
    note: z.string().max(2000).nullable().optional(),
    closed: z.boolean().optional(),
    working_balance: milliunitsSchema.optional(),
    user_id: personSchema,
    currency: accountCurrencySchema.optional(),
    link: accountLinkSchema.optional(),
    date: bookedOn,
  }),
  output: accountRowSchema,
  method: 'PATCH',
  path: '/accounts/:id',
  kind: 'write',
  expose: EXPOSE_ALL,
});

export const accountIdentityGet = defineOperation({
  name: 'budget_account_identity_get',
  description:
    "Who holds an account and at which bank: document (CPF or CNPJ), bank code, ISPB, branch, account number and holder name, each with its source ('bank' = sent by the bank, 'user' = typed by the user; sync never replaces a 'user' value, also when it is null). '*' marks a digit the bank hid. All null when nothing is known.",
  input: z.object({ id: idSchema, budget_id: budgetId }),
  output: accountIdentitySchema,
  method: 'GET',
  path: '/accounts/:id/identity',
  kind: 'read',
  expose: EXPOSE_ALL,
});

/** One typed identity value: any punctuation; null or blank removes the value. */
const identityText = (max: number) => z.string().max(max).nullable().optional();

export const accountIdentitySet = defineOperation({
  name: 'budget_account_identity_set',
  description:
    "Set who holds an account and at which bank. Send only the fields to change: each one sent gets source 'user' and bank sync no longer replaces it; null removes the value and keeps it removed. A value equal to the stored one is ignored. use_bank hands fields back to the bank: the user's value is dropped and the next sync of a linked account fills it. Punctuation is accepted. A value that cannot be read, or a complete CPF/CNPJ with wrong check digits, is a 400 and nothing is saved; 409 while a bank sync is writing this account.",
  input: z.object({
    id: idSchema,
    budget_id: budgetId,
    document: identityText(40).describe('CPF (11 digits) or CNPJ (14); the type follows from the length'),
    bank_code: identityText(10).describe("The bank's 3-digit COMPE code; the ISPB is filled from it"),
    branch: identityText(20).describe('Branch (agencia); a check digit after a hyphen is dropped'),
    account_number: identityText(40).describe('Account number with its check digit after a hyphen (12345-6)'),
    holder_name: identityText(MAX_HOLDER_NAME),
    use_bank: z
      .array(z.enum(['document', 'bank_code', 'branch', 'account_number', 'holder_name']))
      .max(5)
      .optional()
      .describe("Fields to hand back to the bank; only a 'user' field changes. Not together with a value for the same field"),
  }),
  output: accountIdentitySchema,
  method: 'PATCH',
  path: '/accounts/:id/identity',
  kind: 'write',
  expose: EXPOSE_ALL,
});

export const accountsReconcile = defineOperation({
  name: 'budget_accounts_reconcile',
  description:
    'Reconcile an account to a stated balance (stated_balance, integer MILLIUNITS, 12.34 = 12340): the stated balance is the account\'s working balance (cleared + uncleared); an adjustment transaction books the difference against it, and every row is locked as reconciled. Or lock everything as reconciled with reconcile_all.',
  input: z.object({
    id: idSchema,
    budget_id: budgetId,
    stated_balance: milliunitsSchema,
    reconcile_all: z.boolean().optional(),
    date: bookedOn,
  }),
  output: noContent,
  method: 'PATCH',
  path: '/accounts/:id/reconcile',
  kind: 'write',
  expose: EXPOSE_ALL,
});

export const accountsDelete = defineOperation({
  name: 'budget_accounts_delete',
  description: 'Delete a CLOSED account and every transaction it held (soft delete).',
  input: z.object({ id: idSchema, budget_id: budgetId }),
  output: noContent,
  method: 'DELETE',
  path: '/accounts/:id',
  query: ['budget_id'],
  kind: 'destructive',
  expose: EXPOSE_NO_MCP,
});
