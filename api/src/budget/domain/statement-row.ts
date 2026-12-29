/**
 * What an imported statement row says, in typed form: the file's row
 * (`statement_rows`) and who is on the other side (`transaction_other_parties`).
 * Pure; one reading for both the bulk import and the backfill of rows stored
 * before these tables.
 *
 * The input is the parser's `metadata` (the parsed statement row, still stored as
 * `transactions.metadata`). The other party is read only from Contabilizei rows:
 * its `counterparty` object, and the description text for what that lacks.
 */

import {
  normalizeAccountNumber,
  normalizeBranch,
  normalizeDocument,
  normalizeHolderName,
  type OtherParty,
} from '@shared/domain/bank-identity';

/** The `statement_rows` columns (migration 0014). */
export interface StatementRow {
  source: string | null;
  line_number: number | null;
  original_line: string | null;
  description: string | null;
  external_id: string | null;
  card: string | null;
  entry_type: string | null;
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
  return {
    source,
    line_number: typeof line === 'number' && Number.isInteger(line) && line > 0 && line <= MAX_LINE_NUMBER ? line : null,
    original_line: sent ?? text(lineFromCells(source, meta?.columns)),
    description: text(meta?.description),
    external_id: text(meta?.id),
    card: text(meta?.card),
    entry_type: text(meta?.type),
  };
}

/** `Agência: 0001 / Conta: *****417`: the slash between the two is Contabilizei's way of writing it. */
const BRANCH_ACCOUNT_RE = /Ag[êe]ncia:\s*([^\s/]+)\s*\/\s*Conta:\s*(\S+)/i;
/** `Pix enviado - NAME`, `Pix recebido NAME`: the rest of the first line is the name. */
const PAYMENT_RE = /^\s*(?:pix|ted|doc|transfer[êe]ncia)\s+(?:enviad[oa]|recebid[oa])(?!\p{L})\s*(?:[-–]\s*)?(.*)$/iu;
/** A line that is only a document: digits, mask marks and CPF / CNPJ punctuation. */
const DOCUMENT_LINE_RE = /^(?=.*\d)[\d*•●#Xx./-]{11,}$/;
/** A punctuated CPF or CNPJ inside a line (text whose line breaks are gone). */
const DOCUMENT_RE = /(?<![\w*•])(?:[\d*•●#Xx]{3}\.[\d*•●#Xx]{3}\.[\d*•●#Xx]{3}-[\d*•●#Xx]{2}|[\d*•●#Xx]{2}\.[\dA-Z*•●#]{3}\.[\dA-Z*•●#]{3}\/[\dA-Z*•●#]{4}-[\d*•●#Xx]{2})(?![\w*•])/;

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
 * line, or after ` - ` in a description that also names the bank account.
 */
export function partyFromDescription(description: string): DescribedParty {
  const lines = description.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const bank = BRANCH_ACCOUNT_RE.exec(description);
  const head = lines[0] ?? '';
  const after = PAYMENT_RE.exec(head)?.[1] ?? (bank ? /\s-\s(.*)$/.exec(head)?.[1] : undefined);
  let name = after ?? '';
  // Run together on one line: the name ends where the document or the bank account starts.
  for (const re of [/Ag[êe]ncia:/i, DOCUMENT_RE]) {
    const at = name.search(re);
    if (at >= 0) name = name.slice(0, at);
  }
  return {
    name: name.replace(/[\s…–-]+$/, '').trim() || null,
    document: lines.slice(1).find((l) => DOCUMENT_LINE_RE.test(l)) ?? DOCUMENT_RE.exec(description)?.[0] ?? null,
    branch: bank?.[1] ?? null,
    account: bank?.[2] ?? null,
  };
}

/**
 * Which description to read, if any. A Contabilizei row; any row that writes its
 * bank account the Contabilizei way (rows stored before the parser existed); and
 * a row with no parsed data that came from a file without row ids (`YNAB:`
 * import id) and starts like a payment.
 */
function descriptionToRead(source: string | null, description: string | null, importId: string | null): string | null {
  if (description === null) return null;
  if (source === 'contabilizei' || BRANCH_ACCOUNT_RE.test(description)) return description;
  return source === null && importId?.startsWith('YNAB:') && PAYMENT_RE.test(description.split(/\r?\n/, 1)[0]!) ? description : null;
}

/** The other side of an imported row in stored form, or null when the row names nobody. */
export function otherPartyOf({ metadata, text: statementText, amount, importId }: PartyInput): OtherParty | null {
  const meta = record(metadata);
  const counterparty = record(meta?.counterparty);
  const description = descriptionToRead(text(meta?.source), text(meta?.description) ?? text(statementText), importId);
  if (counterparty === null && description === null) return null;
  const described = description === null ? null : partyFromDescription(description);
  const document = normalizeDocument(text(counterparty?.document)) ?? normalizeDocument(described?.document);
  const party: OtherParty = {
    direction: amount > 0 ? 'payer' : 'receiver',
    name: normalizeHolderName(text(counterparty?.name) ?? described?.name),
    document: document?.document ?? null,
    documentType: document?.documentType ?? null,
    bankCode: null,
    ispb: null,
    branch: normalizeBranch(text(counterparty?.agency)) ?? normalizeBranch(described?.branch),
    accountNumber: normalizeAccountNumber(text(counterparty?.account)) ?? normalizeAccountNumber(described?.account),
  };
  return party.name ?? party.document ?? party.branch ?? party.accountNumber ? party : null;
}
