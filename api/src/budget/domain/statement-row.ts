/**
 * What an imported statement row says, in typed form: the file's row
 * (`statement_rows`) and who is on the other side (`transaction_other_parties`).
 * Pure; one reading for both the bulk import and the backfill of rows stored
 * before these tables.
 *
 * The input is the parser's `metadata` (the parsed statement row, still stored as
 * `transactions.metadata`). The other party is read only from Contabilizei rows:
 * its `counterparty` object, and the description text for what that lacks. A
 * wrong value would later make a false match or a false conflict, so what the
 * text does not prove is not stored.
 */

import { NO_BANK_FIELDS, type BankFields } from '@shared/domain/field-rule';
import type { KeptRecord } from '@shared/domain/typed-expression';
import {
  normalizeAccountNumber,
  normalizeBranch,
  normalizeDocument,
  normalizeHolderName,
  type OtherParty,
  type PartyDirection,
} from '@shared/domain/bank-identity';

/** The `statement_rows` columns (migrations 0014 and 0029). */
export interface StatementRow {
  source: string | null;
  line_number: number | null;
  original_line: string | null;
  description: string | null;
  external_id: string | null;
  card: string | null;
  entry_type: string | null;
  /** The parser's `counterparty` as it wrote it; `transaction_other_parties` has the normalized reading. */
  counterparty_name: string | null;
  counterparty_document: string | null;
  counterparty_agency: string | null;
  counterparty_account: string | null;
}

/** The facts of one row the other party is read from. */
export interface PartyInput {
  metadata: unknown;
  /** The statement text the row was stored with; the metadata's description wins over it. */
  text: string | null;
  /** Signed milliunits: money in means the other side paid. */
  amount: number;
  importId: string | null;
}

/** The largest value of the `line_number` column. */
const MAX_LINE_NUMBER = 2_147_483_647;

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/** A text cell as stored: Postgres takes no NUL; blank means absent. */
function text(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const clean = value.replaceAll('\0', '');
  return clean.trim() === '' ? null : clean;
}

/**
 * The row's cells as one text, for a row whose sender did not send the file's
 * line (rows stored before it was kept, and app versions that do not send it).
 * The Itaú TXT has a known column order, so its line comes back as written. A
 * JSON object keeps no header order, so every other source gets one
 * `header: value` per line.
 */
function lineFromCells(source: string | null, columns: unknown): string | null {
  const cells = Object.entries(record(columns) ?? {}).filter((entry): entry is [string, string] => typeof entry[1] === 'string');
  if (cells.length === 0) return null;
  if (source !== 'itau-extrato-txt') return cells.map(([header, value]) => `${header}: ${value}`).join('\n');
  const position = (header: string): number => {
    const named = ['date', 'description', 'amount'].indexOf(header);
    return named >= 0 ? named : Number(/^column (\d+)$/.exec(header)?.[1] ?? Number.MAX_SAFE_INTEGER) - 1;
  };
  return cells
    .sort(([a], [b]) => position(a) - position(b))
    .map(([, value]) => value)
    .join(';');
}

/** The `statement_rows` row of a bulk row, or null when nothing says it came from a file. */
export function statementRowOf(metadata: unknown, originalLine?: string | null): StatementRow | null {
  const meta = record(metadata);
  const source = text(meta?.source);
  const sent = text(originalLine);
  if (source === null && sent === null) return null;
  const line = meta?.line;
  const counterparty = record(meta?.counterparty);
  return {
    source,
    line_number: typeof line === 'number' && Number.isInteger(line) && line > 0 && line <= MAX_LINE_NUMBER ? line : null,
    original_line: sent ?? text(lineFromCells(source, meta?.columns)),
    description: text(meta?.description),
    external_id: text(meta?.id),
    card: text(meta?.card),
    entry_type: text(meta?.type),
    counterparty_name: text(counterparty?.name),
    counterparty_document: text(counterparty?.document),
    counterparty_agency: text(counterparty?.agency),
    counterparty_account: text(counterparty?.account),
  };
}

const BRANCH_RE = /Ag[êe]ncia:/i;
/**
 * A punctuated CPF or CNPJ. `…` is one character the source cut out (real rows
 * have `***.***.**…-44`): the punctuation around it fixes every position, and
 * with more than one cut the shape no longer fits.
 */
const DOCUMENT_RE = /(?<![\w*•])(?:[\d*•●#Xx…]{3}\.[\d*•●#Xx…]{3}\.[\d*•●#Xx…]{3}-[\d*•●#Xx…]{2}|[\d*•●#Xx…]{2}\.[\dA-Z*•●#…]{3}\.[\dA-Z*•●#…]{3}\/[\dA-Z*•●#…]{4}-[\d*•●#Xx…]{2})(?![\w*•])/;

/** The document inside `value` when it is punctuated as one, a cut character read as hidden. */
function punctuatedDocument(value: string | null): string | null {
  return DOCUMENT_RE.exec(value ?? '')?.[0].replaceAll('…', '*') ?? null;
}

/** A name ends where a document or the bank account starts (text run together on one line). */
function cleanName(value: string | null | undefined): string | null {
  let name = value ?? '';
  for (const re of [BRANCH_RE, DOCUMENT_RE]) {
    const at = name.search(re);
    if (at >= 0) name = name.slice(0, at);
  }
  return name.replace(/[\s…–-]+$/, '').trim() || null;
}

/** `Agência: 0001 / Conta: *****417`: the slash between the two is Contabilizei's way of writing it. */
const BRANCH_ACCOUNT_RE = /Ag[êe]ncia:\s*([^\s/]+)\s*\/\s*Conta:\s*(\S+)/i;
/** `Pix enviado - NAME`, `Pix recebido NAME`: which way it went, and the name on the rest of the line. */
const PAYMENT_RE = /^\s*(?:pix|ted|doc|transfer[êe]ncia)\s+(enviad|recebid)[oa](?!\p{L})\s*(?:[-–]\s*)?(.*)$/iu;
/** A whole line that can only be a document: digits, mask marks and CPF / CNPJ punctuation. */
const DOCUMENT_LINE_RE = /^(?=.*\d)[\d*•●#Xx./-]{11,}$/;
const firstLine = (description: string): string => description.trimStart().split(/\r?\n/, 1)[0]!;

/** The other side as a description spells it out, not yet normalized. */
export interface DescribedParty {
  name: string | null;
  document: string | null;
  branch: string | null;
  account: string | null;
}

/**
 * Read a Contabilizei description: `Pix enviado - NAME` / document /
 * `Agência: N / Conta: N`, over several lines or run together. Every part is
 * null when the text does not have it. A name is taken only from a payment
 * line, or after ` - ` in a description that also names the bank account. A
 * document is taken when punctuated as one; bare digits (which may be a phone
 * or a boleto number) only from the line between the payment and its account.
 */
export function partyFromDescription(description: string): DescribedParty {
  const lines = description.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const bank = BRANCH_ACCOUNT_RE.exec(description);
  const head = lines[0] ?? '';
  const payment = PAYMENT_RE.exec(head);
  const between = payment && lines.findIndex((l) => BRANCH_RE.test(l)) === 2 ? lines[1]! : '';
  return {
    name: cleanName(payment?.[2] ?? (bank ? /\s-\s(.*)$/.exec(head)?.[1] : undefined)),
    document: punctuatedDocument(description) ?? (DOCUMENT_LINE_RE.test(between) ? between : null),
    branch: bank?.[1] ?? null,
    account: bank?.[2] ?? null,
  };
}

/**
 * A payment line as Contabilizei writes it. Other banks go on with `de`, `para`
 * or `pelo Pix` before the name.
 */
function looksLikeContabilizeiPayment(description: string): boolean {
  const name = /^pix\s+(?:enviado|recebido)\s+(?:-\s+)?(.*)/i.exec(firstLine(description))?.[1];
  return name !== undefined && /^[\p{L}\d]/u.test(name) && !/^(?:de|para|pelo|pela)\s/.test(name);
}

/**
 * Which description to read, if any. A Contabilizei row; any row that writes its
 * bank account the Contabilizei way (rows stored before the parser existed); and
 * a row with no parsed data that came from a file without row ids (`YNAB:`
 * import id) and has Contabilizei's payment line.
 */
function descriptionToRead(source: string | null, description: string | null, importId: string | null): string | null {
  if (description === null) return null;
  if (source === 'contabilizei' || BRANCH_ACCOUNT_RE.test(description)) return description;
  return source === null && importId?.startsWith('YNAB:') && looksLikeContabilizeiPayment(description) ? description : null;
}

/** `enviado` / `recebido` says which side the other one is on; else the sign does (money in: they paid). */
function directionOf(description: string | null, amount: number): PartyDirection {
  const verb = PAYMENT_RE.exec(firstLine(description ?? ''))?.[1]?.toLowerCase();
  if (verb) return verb === 'enviad' ? 'receiver' : 'payer';
  return amount > 0 ? 'payer' : 'receiver';
}

/** The other side of an imported row in stored form, or null when the row names nobody. */
export function otherPartyOf({ metadata, text: statementText, amount, importId }: PartyInput): OtherParty | null {
  const meta = record(metadata);
  const counterparty = record(meta?.counterparty);
  const description = descriptionToRead(text(meta?.source), text(meta?.description) ?? text(statementText), importId);
  if (counterparty === null && description === null) return null;
  const described = description === null ? null : partyFromDescription(description);
  // The app's counterparty object takes any long number as the document: only a punctuated one is taken from it.
  const document = normalizeDocument(punctuatedDocument(text(counterparty?.document))) ?? normalizeDocument(described?.document);
  const party: OtherParty = {
    direction: directionOf(description, amount),
    name: normalizeHolderName(cleanName(text(counterparty?.name)) ?? described?.name),
    document: document?.document ?? null,
    documentType: document?.documentType ?? null,
    bankCode: null,
    ispb: null,
    branch: normalizeBranch(text(counterparty?.agency)) ?? normalizeBranch(described?.branch),
    accountNumber: normalizeAccountNumber(text(counterparty?.account)) ?? normalizeAccountNumber(described?.account),
  };
  return party.name ?? party.document ?? party.branch ?? party.accountNumber ? party : null;
}

/** What field rules match on a row of a statement file, before it is stored (stored rows: `store/bank-fields.ts`). */
export function statementBankFields(input: PartyInput): BankFields {
  const party = otherPartyOf(input);
  return {
    ...NO_BANK_FIELDS,
    source: 'file',
    direction: party?.direction ?? null,
    name: party?.name ?? null,
    document: party?.document ?? null,
    document_type: party?.documentType ?? null,
    branch: party?.branch ?? null,
    account_number: party?.accountNumber ?? null,
  };
}

/** What the typed tables will keep of a file row's object, for old expressions, before it is stored (stored rows: `store/bank-fields.ts`). */
export function statementKept(metadata: unknown, originalLine?: string | null): KeptRecord | null {
  const row = statementRowOf(metadata, originalLine);
  if (row === null) return null;
  const { counterparty_name: name, counterparty_document: document, counterparty_agency: agency, counterparty_account: account } = row;
  return {
    description: row.description,
    category: null,
    operationType: null,
    paymentData: { paymentMethod: null, payer: null, receiver: null },
    merchant: { name: null, cnpj: null },
    counterparty: name ?? document ?? agency ?? account ? { name, document, agency, account } : null,
  };
}
