/**
 * What is stored of the original of an imported row, as fields: the provider's own tables (`bank`, `card`, `payer`,
 * `receiver`) or the line of the imported file (`file`), and the other party the app read from either (`other_party`). A key
 * that is absent was not sent. The names are the columns' (`pluggy_transactions`, `pluggy_card_transactions`,
 * `pluggy_transaction_parties`, `statement_rows`, `transaction_other_parties`; migrations 0014 to 0029).
 */
import { z } from '../../zod';

const text = z.string().optional();
const int = z.number().int().optional();
/** Integer milliunits, with the provider's own sign (a card purchase is positive). */
const milli = z.number().int().optional();
/** ISO timestamp. */
const time = z.string().optional();
/** `YYYY-MM-DD`. */
const day = z.string().optional();

const partySchema = z.object({
  name: text,
  document: text.describe('CPF or CNPJ without punctuation, "*" for a position the bank hid.'),
  document_type: z.enum(['cpf', 'cnpj']).optional(),
  bank_code: text,
  ispb: text,
  branch: text,
  account_number: text,
});

/** One side of a bank's payment. `sent_*`: the same number exactly as the bank wrote it. */
export const bankRecordPartySchema = partySchema.extend({
  sent_document: text,
  sent_bank_code: text,
  sent_ispb: text,
  sent_branch: text,
  sent_account_number: text,
});

export const bankRecordSchema = z.object({
  /** The bank's or the file's text of the row. */
  text: z.string().nullable(),
  bank: z
    .object({
      pluggy_account_id: text,
      bank_time: time,
      day_order: int,
      type: text,
      status: text,
      description_raw: text,
      category: text,
      pluggy_category_id: text,
      operation_type: text,
      operation_type_additional_info: text,
      provider_code: text,
      provider_transaction_ref: text,
      currency_code: text,
      amount_in_account_currency: milli,
      balance: milli,
      payment_method: text,
      payment_reason: text,
      payment_reference_number: text,
      payment_receiver_reference: text,
      payment_authentication_code: text,
      boleto_digitable_line: text,
      boleto_barcode: text,
      boleto_base_amount: milli,
      boleto_penalty_amount: milli,
      boleto_interest_amount: milli,
      boleto_discount_amount: milli,
      merchant_name: text,
      merchant_legal_name: text,
      merchant_cnpj: text,
      merchant_cnae: text,
      merchant_category: text,
      pluggy_created_at: time,
      pluggy_updated_at: time,
    })
    .nullable()
    .describe('Money is integer milliunits.'),
  card: z
    .object({
      card_number: text,
      pluggy_bill_id: text,
      bill_post_date: day,
      bill_forecast_date: text,
      transaction_date_time: time,
      payment_type: text,
      payee_mcc: int,
      installment_number: int,
      total_installments: int,
      total_amount: milli,
      purchase_date: day,
      other_credits_type: text,
      other_credits_additional_info: text,
      fee_type: text,
      fee_type_additional_info: text,
    })
    .nullable()
    .describe('Money is integer milliunits.'),
  /** Both sides of the payment, as the bank labels them. */
  payer: bankRecordPartySchema.nullable(),
  receiver: bankRecordPartySchema.nullable(),
  file: z
    .object({
      source: text,
      line_number: int,
      original_line: text,
      description: text,
      external_id: text,
      card: text,
      entry_type: text,
      counterparty_name: text,
      counterparty_document: text,
      counterparty_agency: text,
      counterparty_account: text,
    })
    .nullable()
    .describe('`counterparty_*`: the other party exactly as the parser of the file wrote it.'),
  other_party: partySchema.extend({ direction: z.enum(['payer', 'receiver']) }).nullable(),
});

export type BankRecord = z.output<typeof bankRecordSchema>;
export type BankRecordParty = z.output<typeof bankRecordPartySchema>;
