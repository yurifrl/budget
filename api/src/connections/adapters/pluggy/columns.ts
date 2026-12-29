/**
 * Pluggy's transaction and account objects as columns (migrations 0014 to 0016). Pure. The sync (fresh objects) and the
 * backfill (stored `raw_payload`) both read them here, so a row is the same whichever wrote it.
 *
 * A value that is absent or malformed becomes null: a strange field must not stop a transaction from importing.
 */
import {
  normalizeAccountNumber,
  normalizeBankCode,
  normalizeBranch,
  normalizeDocument,
  normalizeHolderName,
  normalizeIspb,
  withBothBankCodes,
  type AccountIdentity,
} from '@shared/domain/bank-identity';

import type { ProviderColumns, ProviderRow } from '../../types';
import { milliFrom } from './money';
import type { Account } from './types';

type Parse = (value: unknown) => string | number | null;

const numberOf = (value: unknown): number | null => {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return typeof n === 'number' && Number.isFinite(n) ? n : null;
};

/** As sent; blank is null. */
const text: Parse = (value) => {
  if (typeof value === 'number') return String(value);
  return typeof value === 'string' && value.trim() !== '' ? value : null;
};
const int: Parse = (value) => {
  const n = numberOf(value);
  return n !== null && Number.isInteger(n) && Math.abs(n) <= 2_147_483_647 ? n : null;
};
const money: Parse = (value) => {
  const n = numberOf(value);
  const milli = n === null ? null : milliFrom(n);
  return milli !== null && Number.isSafeInteger(milli) ? milli : null;
};
/** A real calendar day, from a date or a timestamp. */
const day: Parse = (value) => {
  const iso = typeof value === 'string' ? value.trim().slice(0, 10) : '';
  if (!/^[12]\d{3}-\d{2}-\d{2}$/.test(iso)) return null;
  const parsed = new Date(`${iso}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(iso) ? iso : null;
};
/** An instant; without a time zone it is UTC, never this machine's zone. */
const time: Parse = (value) => {
  if (day(value) === null) return null;
  const sent = (value as string).trim();
  const zoned = sent.length === 10 || /(Z|[+-]\d{2}:?\d{2})$/i.test(sent) ? sent : `${sent}Z`;
  const parsed = new Date(zoned);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
};

/** column -> where it is in the object (first non-null path wins) and how it is read. */
type Fields = Record<string, readonly [Parse, ...string[]]>;

const TRANSACTION_FIELDS: Fields = {
  bank_time: [time, 'date'],
  day_order: [int, 'order'],
  type: [text, 'type'],
  status: [text, 'status'],
  description_raw: [text, 'descriptionRaw'],
  category: [text, 'category'],
  pluggy_category_id: [text, 'categoryId'],
  operation_type: [text, 'operationType'],
  operation_type_additional_info: [text, 'operationTypeAdditionalInfo'],
  provider_code: [text, 'providerCode'],
  provider_transaction_ref: [text, 'providerId'],
  currency_code: [text, 'currencyCode'],
  amount_in_account_currency: [money, 'amountInAccountCurrency'],
  balance: [money, 'balance'],
  payment_method: [text, 'paymentData.paymentMethod'],
  payment_reason: [text, 'paymentData.reason'],
  payment_reference_number: [text, 'paymentData.referenceNumber'],
  payment_receiver_reference: [text, 'paymentData.receiverReferenceId'],
  payment_authentication_code: [text, 'paymentData.authenticationCode'],
  boleto_digitable_line: [text, 'paymentData.boletoMetadata.digitableLine'],
  boleto_barcode: [text, 'paymentData.boletoMetadata.barcode'],
  boleto_base_amount: [money, 'paymentData.boletoMetadata.baseAmount'],
  boleto_penalty_amount: [money, 'paymentData.boletoMetadata.penaltyAmount'],
  boleto_interest_amount: [money, 'paymentData.boletoMetadata.interestAmount'],
  boleto_discount_amount: [money, 'paymentData.boletoMetadata.discountAmount'],
  merchant_name: [text, 'merchant.name'],
  merchant_legal_name: [text, 'merchant.businessName'],
  merchant_cnpj: [text, 'merchant.cnpj'],
  merchant_cnae: [text, 'merchant.cnae'],
  merchant_category: [text, 'merchant.category'],
  pluggy_created_at: [time, 'createdAt'],
  pluggy_updated_at: [time, 'updatedAt'],
};

const CARD_FIELDS: Fields = {
  card_number: [text, 'creditCardMetadata.cardNumber'],
  pluggy_bill_id: [text, 'creditCardMetadata.billId'],
  bill_post_date: [day, 'creditCardMetadata.billPostDate'],
  bill_forecast_date: [text, 'creditCardMetadata.billForecastDate'],
  transaction_date_time: [time, 'creditCardMetadata.transactionDateTime'],
  payment_type: [text, 'creditCardMetadata.paymentType'],
  payee_mcc: [int, 'creditCardMetadata.payeeMCC'],
  // Both spellings Pluggy has used, as readInstallmentMeta does.
  installment_number: [int, 'creditCardMetadata.installmentNumber', 'creditCardMetadata.instalmentNumber'],
  total_installments: [int, 'creditCardMetadata.totalInstallments', 'creditCardMetadata.totalInstalments'],
  total_amount: [money, 'creditCardMetadata.totalAmount'],
  purchase_date: [day, 'creditCardMetadata.purchaseDate'],
  other_credits_type: [text, 'creditCardMetadata.otherCreditsType'],
  other_credits_additional_info: [text, 'creditCardMetadata.otherCreditsAdditionalInfo'],
  fee_type: [text, 'creditCardMetadata.feeType'],
  fee_type_additional_info: [text, 'creditCardMetadata.feeTypeAdditionalInfo'],
};

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

const at = (source: unknown, path: string): unknown =>
  path.split('.').reduce<unknown>((value, key) => (isRecord(value) ? value[key] : undefined), source);

function read(raw: unknown, fields: Fields): ProviderColumns {
  const out: ProviderColumns = {};
  for (const [column, [parse, ...paths]] of Object.entries(fields)) {
    out[column] = paths.reduce<string | number | null>((found, path) => found ?? parse(at(raw, path)), null);
  }
  return out;
}

const scalar = (value: unknown): string | number | null => (typeof value === 'string' || typeof value === 'number' ? value : null);

/** One side of `paymentData` in stored form; null when nothing in it could be read. */
function participant(side: unknown): AccountIdentity | null {
  if (!isRecord(side)) return null;
  const sent = side.documentNumber;
  const document = isRecord(sent) ? normalizeDocument(scalar(sent.value), text(sent.type) as string | null) : normalizeDocument(scalar(sent));
  const routing = scalar(side.routingNumber);
  const identity: AccountIdentity = {
    document: document?.document ?? null,
    documentType: document?.documentType ?? null,
    ...withBothBankCodes({
      bankCode: normalizeBankCode(routing),
      // Some send the 8-digit ISPB where the 3-digit code belongs.
      ispb: normalizeIspb(scalar(side.routingNumberISPB)) ?? (/^\d{8}$/.test(String(routing ?? '').trim()) ? normalizeIspb(routing) : null),
    }),
    branch: normalizeBranch(scalar(side.branchNumber)),
    accountNumber: normalizeAccountNumber(scalar(side.accountNumber)),
    holderName: typeof side.name === 'string' ? normalizeHolderName(side.name) : null,
  };
  return Object.values(identity).some((value) => value !== null) ? identity : null;
}

/**
 * One transaction object as rows. `amount`: signed milliunits as the ledger has it (negative = money out), which says which
 * side of `paymentData` is ours: the receiver of money in, the payer of money out.
 */
export function pluggyRow(raw: unknown, amount: number): ProviderRow {
  const direction = amount >= 0 ? 'payer' : 'receiver';
  const other = participant(at(raw, `paymentData.${direction}`));
  const own = participant(at(raw, `paymentData.${direction === 'payer' ? 'receiver' : 'payer'}`));
  let otherParty: ProviderRow['otherParty'] = null;
  if (other) {
    const { holderName, ...fields } = other;
    otherParty = { ...fields, direction, name: holderName };
  }
  return {
    transaction: {
      ...read(raw, TRANSACTION_FIELDS),
      own_name: own?.holderName ?? null,
      own_document: own?.document ?? null,
      own_document_type: own?.documentType ?? null,
      own_bank_code: own?.bankCode ?? null,
      own_ispb: own?.ispb ?? null,
      own_branch: own?.branch ?? null,
      own_account_number: own?.accountNumber ?? null,
    },
    card: isRecord(at(raw, 'creditCardMetadata')) ? read(raw, CARD_FIELDS) : null,
    otherParty,
  };
}

/** "bank/branch/account", "branch/account" or "account", as Pluggy writes `bankData.transferNumber` and `number`. */
function splitNumber(value: unknown): Pick<AccountIdentity, 'bankCode' | 'ispb' | 'branch' | 'accountNumber'> {
  const parts = typeof value === 'string' ? value.split('/').map((part) => part.trim()) : [];
  if (parts.length > 3) parts.length = 0;
  const [account, branch, bank] = parts.reverse();
  return {
    bankCode: normalizeBankCode(bank),
    ispb: bank !== undefined && /^\d{8}$/.test(bank) ? normalizeIspb(bank) : null,
    branch: normalizeBranch(branch),
    accountNumber: normalizeAccountNumber(account),
  };
}

/** Who holds an upstream account. A card's `number` is card digits, never an account number: only its holder is read. */
export function pluggyAccountIdentity(account: Account): AccountIdentity {
  const document = normalizeDocument(account.taxNumber);
  const transfer = splitNumber(account.type === 'BANK' ? at(account, 'bankData.transferNumber') : null);
  const number = splitNumber(account.type === 'BANK' ? account.number : null);
  const plain = (value: string | null) => value?.replace('-', '');
  return {
    document: document?.document ?? null,
    documentType: document?.documentType ?? null,
    ...withBothBankCodes(transfer.bankCode ?? transfer.ispb ? transfer : number),
    branch: transfer.branch ?? number.branch,
    accountNumber:
      // Same digits: the one that marks its check digit says more.
      transfer.accountNumber === null || (plain(transfer.accountNumber) === number.accountNumber?.replace('-', '') && number.accountNumber?.includes('-'))
        ? number.accountNumber
        : transfer.accountNumber,
    holderName: normalizeHolderName(account.owner),
  };
}

const partyColumns = (side: 'payer' | 'receiver'): [string, string][] =>
  Object.entries({
    name: 'name',
    'documentNumber.value': 'document',
    'documentNumber.type': 'document_type',
    routingNumber: 'bank_code',
    routingNumberISPB: 'ispb',
    branchNumber: 'branch',
    accountNumber: 'account_number',
  }).map(([key, column]) => [`paymentData.${side}.${key}`, `transaction_other_parties.${column} / pluggy_transactions.own_${column}`]);

/** Every key path of the transaction object that has a home -> `table.column`. What is not here is lost with the JSON. */
export const PLUGGY_KEY_COLUMNS: ReadonlyMap<string, string> = new Map([
  ['id', 'connection_transactions.external_transaction_id'],
  ['accountId', 'accounts.external_account_id'],
  ['amount', 'connection_transactions.synced_amount'],
  ['description', 'connection_transactions.bank_text'],
  ...partyColumns('payer'),
  ...partyColumns('receiver'),
  ...(
    [
      ['pluggy_transactions', TRANSACTION_FIELDS],
      ['pluggy_card_transactions', CARD_FIELDS],
    ] as const
  ).flatMap(([table, fields]) => Object.entries(fields).flatMap(([column, [, ...paths]]) => paths.map((path): [string, string] => [path, `${table}.${column}`]))),
]);
