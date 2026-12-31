/**
 * What the bank or the file said about a row, from the typed tables, in the shape field rules match
 * (`BankFields`, shared/src/domain/field-rule.ts), and the text text rules match. The one reading of it from the database: rule apply, the group review and
 * the Transfers page all use it. Rows still being imported have the same facts computed from what arrived
 * (`providerBankFields` in connections/provider-rows.ts, `statementBankFields` and `statementKept` in domain/statement-row.ts).
 */
import type { BankRecord, BankRecordParty } from '@shared/contracts/budget/bank-record';
import type { BankFields } from '@shared/domain/field-rule';
import type { KeptRecord } from '@shared/domain/typed-expression';

import { sidesFromJson } from '../../connections';
import type { Queryable } from '../../core/db';

/**
 * SQL for JavaScript's `String.prototype.trim` (what the adapters and the importers trim a text with): tab, newline, vertical
 * tab, form feed, carriage return, space, no-break space, the other Unicode space separators, the line and paragraph separators
 * and the byte order mark. `btrim` removes plain spaces only, so a text with a tab or NBSP at an end would be missed.
 */
const JS_SPACE = '[\\t\\n\\v\\f\\r \\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000\\ufeff]';
export const jsTrim = (expr: string): string => `regexp_replace(${expr}, '^${JS_SPACE}+|${JS_SPACE}+$', '', 'g')`;

/**
 * The text the bank sent for a row, or null when it is not known, over `transactions t` and its sync shadow
 * `connection_transactions cs`: a synced row's is the one the last sync recorded, a statement row has only its import text.
 * Never guessed, and never the import name of a synced row (rows stored before renaming rules assigned their payee hold the
 * rewritten name there). ONE reading for the rule apply and the transfer suggestions, so the text a renaming rule is checked
 * against and the text a transfer source is grouped by are the same text.
 */
export const BANK_TEXT_SQL = `CASE WHEN cs.transaction_id IS NOT NULL THEN cs.bank_text ELSE NULLIF(${jsTrim("COALESCE(t.import_payee_name_original, t.import_payee_name, '')")}, '') END`;

/** Needs `transactions t` and its shadow `connection_transactions cs` (left joined). */
export const BANK_FIELDS_JOINS = `
       LEFT JOIN transaction_other_parties op ON op.transaction_id = t.id
       LEFT JOIN pluggy_transactions pt ON pt.transaction_id = t.id`;

export const BANK_FIELDS_SQL = `jsonb_build_object(
              'source', CASE WHEN cs.transaction_id IS NOT NULL THEN 'bank' WHEN t.import_id IS NOT NULL THEN 'file' END,
              'direction', op.direction, 'name', op.name, 'document', op.document, 'document_type', op.document_type,
              'bank_code', op.bank_code, 'ispb', op.ispb, 'branch', op.branch, 'account_number', op.account_number,
              'category', pt.category, 'operation_type', pt.operation_type, 'payment_method', pt.payment_method,
              'merchant_document', pt.merchant_cnpj, 'merchant_name', pt.merchant_name, 'own_document', pt.own_document)`;

/** `KEPT_SQL` needs these too. */
export const KEPT_JOINS = `
       LEFT JOIN pluggy_transaction_parties payer ON payer.transaction_id = t.id AND payer.role = 'payer'
       LEFT JOIN pluggy_transaction_parties receiver ON receiver.transaction_id = t.id AND receiver.role = 'receiver'
       LEFT JOIN statement_rows sr ON sr.transaction_id = t.id`;

const KEPT_SIDE_SQL = (side: 'payer' | 'receiver') => `CASE WHEN ${side}.transaction_id IS NOT NULL THEN jsonb_build_object(
                'name', ${side}.name, 'documentNumber', jsonb_build_object('value', ${side}.sent_document), 'branchNumber', ${side}.sent_branch,
                'accountNumber', ${side}.sent_account_number, 'routingNumber', ${side}.sent_bank_code, 'routingNumberISPB', ${side}.sent_ispb) END`;

/** `KeptRecord`: what the typed tables keep, as sent, of the object an old expression reads; null for a row without any. */
export const KEPT_SQL = `CASE WHEN pt.transaction_id IS NOT NULL OR sr.transaction_id IS NOT NULL THEN jsonb_build_object(
              'description', CASE WHEN cs.transaction_id IS NOT NULL THEN cs.bank_text ELSE sr.description END,
              'category', pt.category, 'operationType', pt.operation_type,
              'paymentData', jsonb_build_object('paymentMethod', pt.payment_method, 'payer', ${KEPT_SIDE_SQL('payer')}, 'receiver', ${KEPT_SIDE_SQL('receiver')}),
              'merchant', jsonb_build_object('name', pt.merchant_name, 'cnpj', pt.merchant_cnpj),
              'counterparty', CASE WHEN cs.transaction_id IS NULL AND num_nonnulls(sr.counterparty_name, sr.counterparty_document, sr.counterparty_agency, sr.counterparty_account) > 0 THEN jsonb_build_object(
                'name', sr.counterparty_name, 'document', sr.counterparty_document, 'agency', sr.counterparty_agency, 'account', sr.counterparty_account) END) END`;

/** The filled columns of a joined table but the ones named, null when the row has none there. */
const filled = (alias: string, ...but: string[]): string =>
  `CASE WHEN ${alias}.transaction_id IS NOT NULL THEN jsonb_strip_nulls(to_jsonb(${alias}) - '{${['transaction_id', 'budget_id', ...but].join(',')}}'::text[]) END`;

/**
 * The `BankRecord` (shared/src/contracts/budget/bank-record.ts) of each of these rows of the budget: everything the typed tables
 * keep of what the bank or the file sent. `own_*` is left out: it repeats one of the two parties. So is the
 * former bank account, a note for the sync. Ids not found are absent.
 * Until the backfill has gone through the budget, sides not stored yet come from the JSON (`sidesFromJson`).
 */
export async function listBankRecords(db: Queryable, budgetId: string, ids: readonly string[]): Promise<Map<string, BankRecord>> {
  if (ids.length === 0) return new Map();
  const res = await db.query<{ id: string; record: BankRecord }>(
    `SELECT t.id, jsonb_build_object(
              'text', ${BANK_TEXT_SQL},
              'bank', ${filled('pt', 'own_name', 'own_document', 'own_document_type', 'own_bank_code', 'own_ispb', 'own_branch', 'own_account_number', 'pluggy_former_account_id')},
              'card', ${filled('pc')},
              'payer', ${filled('payer', 'role')},
              'receiver', ${filled('receiver', 'role')},
              'file', ${filled('sr')},
              'other_party', ${filled('op', 'created_at', 'updated_at')}) AS record
       FROM transactions t
       LEFT JOIN connection_transactions cs ON cs.transaction_id = t.id${BANK_FIELDS_JOINS}${KEPT_JOINS}
       LEFT JOIN pluggy_card_transactions pc ON pc.transaction_id = t.id
      WHERE t.budget_id = $1 AND t.id = ANY($2::text[])`,
    [budgetId, ids],
  );
  const records = new Map(res.rows.map((row) => [row.id, row.record]));
  const party = (side: object | null) => side && (Object.fromEntries(Object.entries(side).filter(([, value]) => value !== null)) as BankRecordParty);
  for (const [id, { payer, receiver }] of await sidesFromJson(db, budgetId, ids)) {
    const record = records.get(id);
    if (record) records.set(id, { ...record, payer: party(payer), receiver: party(receiver) });
  }
  return records;
}

/** The bank fields of each of these rows of the budget; ids not found are absent. */
export async function listBankFields(db: Queryable, budgetId: string, ids: readonly string[]): Promise<Map<string, BankFields>> {
  if (ids.length === 0) return new Map();
  const res = await db.query<{ id: string; bank_fields: BankFields }>(
    `SELECT t.id, ${BANK_FIELDS_SQL} AS bank_fields
       FROM transactions t
       LEFT JOIN connection_transactions cs ON cs.transaction_id = t.id${BANK_FIELDS_JOINS}
      WHERE t.budget_id = $1 AND t.id = ANY($2::text[])`,
    [budgetId, ids],
  );
  return new Map(res.rows.map((row) => [row.id, row.bank_fields]));
}

/** An imported row with what a person recognises it by. */
export interface ImportedBankFields {
  id: string;
  date: string;
  /** Signed milliunits. */
  amount: number;
  account_name: string;
  payee_name: string | null;
  bank_text: string | null;
  bank_fields: BankFields;
  kept: KeptRecord | null;
}

/** Every live imported row of the budget, newest first. */
export async function listImportedBankFields(db: Queryable, budgetId: string): Promise<ImportedBankFields[]> {
  const res = await db.query<ImportedBankFields>(
    `SELECT t.id, t.date::text AS date, t.amount::float8 AS amount, a.name AS account_name, p.name AS payee_name,
            ${BANK_TEXT_SQL} AS bank_text, ${BANK_FIELDS_SQL} AS bank_fields, ${KEPT_SQL} AS kept
       FROM transactions t
       JOIN accounts a ON a.id = t.account_id
       LEFT JOIN payees p ON p.id = t.payee_id
       LEFT JOIN connection_transactions cs ON cs.transaction_id = t.id${BANK_FIELDS_JOINS}${KEPT_JOINS}
      WHERE t.budget_id = $1 AND NOT t.deleted AND NOT a.deleted AND t.import_id IS NOT NULL
      ORDER BY t.date DESC, t.id`,
    [budgetId],
  );
  return res.rows;
}
