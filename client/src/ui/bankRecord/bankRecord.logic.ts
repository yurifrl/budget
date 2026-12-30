/**
 * What the bank or an imported file sent about a transaction (`BankRecord`) as titled groups of label/value lines. Values
 * are data: shown as received, only money, dates and documents are formatted.
 */
import type { BankRecord, BankRecordParty } from '@shared/contracts/budget/bank-record';
import { punctuateDocument, type BankFields } from '@shared/domain/field-rule';

import { commonFields, type KnownField } from '@/domain/fieldRule';
import { formatMilli, formatTimestamp, type MoneyFormat } from '@/domain/format';

import { t } from './i18n';

export interface BankRecordLine {
  key: string;
  label: string;
  value: string;
  /** A code: monospace. */
  mono?: boolean;
}

export interface BankRecordGroup {
  key: string;
  title: string;
  lines: BankRecordLine[];
}

type Format = Pick<MoneyFormat, 'formatMoney' | 'formatDate'>;
type Value = string | number | undefined;
/** How the keys of a part of the record are shown; `null`: another line shows it. The test checks that none is forgotten. */
type Shown<Part> = { [K in keyof Part]?: [label: string, value?: string, mono?: 'mono'] | null };

const statusText = (status: string | undefined): string | undefined => {
  if (status?.toUpperCase() === 'POSTED') return t('bank.status.posted');
  return status?.toUpperCase() === 'PENDING' ? t('bank.status.pending') : status;
};
const typeText = (type: string | undefined): string | undefined => {
  if (type?.toUpperCase() === 'DEBIT') return t('bank.type.debit');
  return type?.toUpperCase() === 'CREDIT' ? t('bank.type.credit') : type;
};

/** The lines of a part, in the order `shown` has them; a value it does not format is shown as it is. */
function linesOf<Part extends Record<string, Value>>(part: Part, shown: Shown<Part>): BankRecordLine[] {
  return Object.entries(shown as Record<string, Shown<Part>[keyof Part]>).flatMap(([key, line]) => {
    if (!line || part[key] === undefined) return [];
    const [label, value, mono] = line;
    return [{ key, label, value: value ?? String(part[key]), ...(mono ? { mono: true } : {}) }];
  });
}

const partyLines = (party: BankRecordParty): BankRecordLine[] =>
  linesOf<BankRecordParty>(party, {
    name: [t('party.name')],
    document: [t('party.document'), party.document && punctuateDocument(party.document)],
    document_type: null,
    bank_code: [t('party.bank')],
    ispb: [t('party.ispb')],
    branch: [t('party.branch')],
    account_number: [t('party.account')],
    sent_document: null,
    sent_bank_code: null,
    sent_ispb: null,
    sent_branch: null,
    sent_account_number: null,
  });

type Bank = NonNullable<BankRecord['bank']>;

function bankLines(bank: Bank, text: string | null, fmt: Format) {
  const money = (milli: number | undefined) => (milli === undefined ? undefined : formatMilli(fmt, milli));
  const time = (iso: string | undefined) => iso && formatTimestamp(fmt, iso);
  const of = (shown: Shown<Bank>) => linesOf<Bank>(bank, shown);
  return {
    bank: of({
      description_raw: bank.description_raw?.trim() === text ? null : [t('bank.descriptionRaw'), bank.description_raw?.trim()],
      type: [t('bank.type'), typeText(bank.type)],
      status: [t('bank.status'), statusText(bank.status)],
      bank_time: [t('bank.time'), time(bank.bank_time)],
      category: [t('bank.category')],
      operation_type: [t('bank.operation')],
      operation_type_additional_info: [t('bank.operationInfo')],
      payment_method: [t('bank.method')],
      payment_reason: [t('bank.reason')],
      amount_in_account_currency: [t('bank.accountAmount'), money(bank.amount_in_account_currency)],
      currency_code: [t('bank.currency')],
      balance: [t('bank.balance'), money(bank.balance)],
      day_order: [t('bank.order')],
    }),
    merchant: of({
      merchant_name: [t('merchant.name')],
      merchant_legal_name: [t('merchant.legalName')],
      merchant_cnpj: [t('party.document'), bank.merchant_cnpj && punctuateDocument(bank.merchant_cnpj)],
      merchant_category: [t('merchant.category')],
      merchant_cnae: [t('merchant.cnae')],
    }),
    boleto: of({
      boleto_digitable_line: [t('boleto.line'), undefined, 'mono'],
      boleto_barcode: [t('boleto.barcode'), undefined, 'mono'],
      boleto_base_amount: [t('boleto.base'), money(bank.boleto_base_amount)],
      boleto_penalty_amount: [t('boleto.penalty'), money(bank.boleto_penalty_amount)],
      boleto_interest_amount: [t('boleto.interest'), money(bank.boleto_interest_amount)],
      boleto_discount_amount: [t('boleto.discount'), money(bank.boleto_discount_amount)],
    }),
    references: of({
      provider_transaction_ref: [t('ref.transaction'), undefined, 'mono'],
      payment_reference_number: [t('ref.payment'), undefined, 'mono'],
      payment_receiver_reference: [t('ref.receiver'), undefined, 'mono'],
      payment_authentication_code: [t('ref.authentication'), undefined, 'mono'],
      provider_code: [t('ref.code'), undefined, 'mono'],
      pluggy_category_id: [t('ref.category'), undefined, 'mono'],
      pluggy_account_id: [t('ref.account'), undefined, 'mono'],
      pluggy_created_at: [t('ref.created'), time(bank.pluggy_created_at)],
      pluggy_updated_at: [t('ref.updated'), time(bank.pluggy_updated_at)],
    }),
  };
}

function cardLines(card: NonNullable<BankRecord['card']>, fmt: Format): BankRecordLine[] {
  const { installment_number: number, total_installments: total } = card;
  const both = number !== undefined && total !== undefined;
  const day = (iso: string | undefined) => iso && fmt.formatDate(iso);
  return linesOf<typeof card>(card, {
    installment_number: [t('card.installment'), both ? t('card.installmentOf', { number, total }) : undefined],
    total_installments: both ? null : [t('card.installments')],
    total_amount: [t('card.total'), card.total_amount === undefined ? undefined : formatMilli(fmt, card.total_amount)],
    purchase_date: [t('card.purchaseDate'), day(card.purchase_date)],
    transaction_date_time: [t('card.time'), card.transaction_date_time && formatTimestamp(fmt, card.transaction_date_time)],
    payment_type: [t('card.paymentType')],
    card_number: [t('card.number')],
    bill_post_date: [t('card.billDate'), day(card.bill_post_date)],
    bill_forecast_date: [t('card.billForecast')],
    fee_type: [t('card.fee')],
    fee_type_additional_info: [t('card.feeInfo')],
    other_credits_type: [t('card.credit')],
    other_credits_additional_info: [t('card.creditInfo')],
    payee_mcc: [t('card.mcc')],
    pluggy_bill_id: [t('card.billId'), undefined, 'mono'],
  });
}

/** The groups that have something to say, in reading order. */
export function bankRecordGroups(record: BankRecord, fmt: Format): BankRecordGroup[] {
  const { text, bank, card, payer, receiver, file, other_party: other } = record;
  const said = bank ? bankLines(bank, text, fmt) : null;
  const textLine = text ? [{ key: 'text', label: t('bank.text'), value: text }] : [];
  const groups: BankRecordGroup[] = [
    { key: 'bank', title: t('group.bank'), lines: said ? [...textLine, ...said.bank] : [] },
    { key: 'payer', title: t('group.payer'), lines: payer ? partyLines(payer) : [] },
    { key: 'receiver', title: t('group.receiver'), lines: receiver ? partyLines(receiver) : [] },
    // One of the two sides above, when there are any.
    { key: 'other', title: other?.direction === 'payer' ? t('group.otherPayer') : t('group.otherReceiver'), lines: other && !payer && !receiver ? partyLines(other) : [] },
    { key: 'merchant', title: t('group.merchant'), lines: said?.merchant ?? [] },
    { key: 'card', title: t('group.card'), lines: card ? cardLines(card, fmt) : [] },
    { key: 'boleto', title: t('group.boleto'), lines: said?.boleto ?? [] },
    {
      key: 'file',
      title: t('group.file'),
      lines: file
        ? [
            ...(file.description === undefined && !said ? textLine : []),
            ...linesOf<typeof file>(file, {
              source: [t('file.source')],
              line_number: [t('file.line')],
              description: [t('file.description')],
              entry_type: [t('file.type')],
              card: [t('file.card')],
              external_id: [t('file.id'), undefined, 'mono'],
              original_line: [t('file.original'), undefined, 'mono'],
              counterparty_name: null,
              counterparty_document: null,
              counterparty_agency: null,
              counterparty_account: null,
            }),
          ]
        : [],
    },
    { key: 'references', title: t('group.references'), lines: said?.references ?? [] },
  ];
  return groups.filter((group) => group.lines.length > 0);
}

const without = <Part extends object>(part: Part | null, keys: readonly (keyof Part)[]): Part | null =>
  part && (Object.fromEntries(Object.entries(part).filter(([key]) => !keys.includes(key as keyof Part))) as Part);

/** The record less what `named` says already, for a page that lists those fields itself: of the other party, only its own side. */
function recordBeside(record: BankRecord, named: BankFields): BankRecord {
  const said = <Key extends string>(pairs: Partial<Record<keyof BankFields, Key>>): Key[] =>
    Object.entries(pairs).flatMap(([field, key]) => (named[field as keyof BankFields] === null ? [] : [key as Key]));
  // One bank is named, by its code where it has one.
  const party = said({ name: 'name', document: 'document', branch: 'branch', account_number: 'account_number', ...(named.bank_code === null ? { ispb: 'ispb' } : { bank_code: 'bank_code' }) });
  const other = without(record.other_party, party);
  return {
    ...record,
    bank: without(record.bank, said({ category: 'category', operation_type: 'operation_type', payment_method: 'payment_method', merchant_name: 'merchant_name', merchant_document: 'merchant_cnpj' })),
    payer: named.direction === 'payer' ? without(record.payer, party) : record.payer,
    receiver: named.direction === 'receiver' ? without(record.receiver, party) : record.receiver,
    other_party: other,
  };
}

/**
 * What the bank or the file said about a row that lists the fields a rule can ask for: those, then the rest of the stored
 * original (an API from before it sends none). Nothing in either: there is nothing to open.
 */
export function bankSaid(row: { bank_fields: BankFields; bank_record?: BankRecord }, fmt: Format): { known: KnownField[]; original: BankRecordGroup[] } {
  return {
    known: commonFields([row.bank_fields]),
    original: row.bank_record ? bankRecordGroups(recordBeside(row.bank_record, row.bank_fields), fmt) : [],
  };
}

/** The groups as text, for copying. */
export const bankRecordText = (groups: readonly BankRecordGroup[]): string =>
  groups.map((group) => [group.title, ...group.lines.map((line) => `${line.label}: ${line.value}`)].join('\n')).join('\n\n');
