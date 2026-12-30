/**
 * Who the other party of a bank row is, so the app can group "looks like a
 * transfer" rows by counterparty and save a rule for that group.
 *
 * It comes from the row's bank fields (`./field-rule`), else from the bank's text:
 * `Agência: 0001 / Conta: 123` fills agency and account only. Null when none of
 * document, agency or account is known.
 *
 * Own documents: a person's own transfers between their accounts carry their
 * own document on both sides. `ownDocuments(rows, known)` collects the ones seen
 * on our own side across the rows, and the ones known from the accounts' bank
 * details. Passing them as `opts.ownDocuments` makes `counterpartyKey` return
 * null for a doc-only counterparty that is one of them, and stops
 * `counterpartyRule` from asking for that document alone; agency + account keys
 * and rules are unaffected.
 *
 * `counterpartyKey` precedence:
 * 1. agency + account, when both are present:
 *    `acct:<digits(agency)>/<digits(account)>`;
 * 2. null when the document is one of `opts.ownDocuments`, else an unmasked one
 *    (no "*"): `doc:<digits(document)>`;
 * 3. the trimmed, lowercased name: `name:<name>`.
 * `digits` keeps only 0-9 and strips leading zeros, keeping at least one
 * digit ("0001" and "1" are the same agency; "00109466" and "109466" the same
 * account).
 */

import { fieldRuleHolds, NO_BANK_FIELDS, readConditions, type BankFields, type FieldConditions } from "./field-rule";

export type Counterparty = {
  document: string | null;
  agency: string | null;
  account: string | null;
  name: string | null;
};

/** How the counterparty helpers learn the person's own documents. */
export type CounterpartyOptions = {
  ownDocuments?: ReadonlySet<string>;
};

const TEXT_ACCOUNT_RE = /Ag[êe]ncia:\s*(\d+)\s*\/\s*Conta:\s*([\d-]+)/i;

/** The account a bank text spells out, as it spells it. */
export function accountInText(text: string | null | undefined): { agency: string; account: string } | null {
  const match = TEXT_ACCOUNT_RE.exec(text ?? "");
  return match && { agency: match[1]!, account: match[2]! };
}

function digits(value: string): string {
  return value.replace(/\D+/g, "").replace(/^0+(?=\d)/, "");
}

/** A masked document is only ever itself. */
const documentKey = (document: string): string => (document.includes("*") ? document : digits(document));

/**
 * The person's own documents, from our own side of the rows (files have none) and `known`: documents known to be theirs,
 * masked ones as the rows spell them.
 */
export function ownDocuments(rows: readonly Pick<BankFields, "own_document">[], known: readonly string[] = []): Set<string> {
  return new Set([...rows.flatMap(({ own_document: own }) => (own === null || own.includes("*") ? [] : [digits(own)])), ...known.map(documentKey)]);
}

/** Is `document` (it may be masked) one of `own`, the documents of the budget's accounts? */
export function isOwnDocument(document: string | null | undefined, own: readonly string[]): boolean {
  return document != null && own.some((mine) => fieldRuleHolds({ document }, { ...NO_BANK_FIELDS, document: mine }));
}

/**
 * Does the rule ask for one of `own` and for nothing that tells one account of its holder from another? It holds for payments
 * between any two of them, so it cannot say which account the other one is.
 */
export function asksOwnDocumentOnly({ document, bank, branch, account_number }: FieldConditions, own: readonly string[]): boolean {
  return bank === undefined && branch === undefined && account_number === undefined && isOwnDocument(document, own);
}

/** The bank fields that name the other party. */
export type PartyFields = Pick<BankFields, "document" | "branch" | "account_number" | "name">;

export function counterpartyOf(fields: PartyFields | null, text?: string | null): Counterparty | null {
  if (fields && (fields.document ?? fields.branch ?? fields.account_number) !== null) {
    return { document: fields.document, agency: fields.branch, account: fields.account_number, name: fields.name };
  }
  const found = accountInText(text);
  return found && { document: null, name: null, ...found };
}

export function counterpartyKey(cp: Counterparty, opts: CounterpartyOptions = {}): string | null {
  if (cp.agency !== null && cp.account !== null) return `acct:${digits(cp.agency)}/${digits(cp.account)}`;
  if (cp.document !== null && opts.ownDocuments?.has(documentKey(cp.document))) return null;
  if (cp.document !== null && !cp.document.includes("*")) return `doc:${digits(cp.document)}`;
  return `name:${cp.name?.trim().toLowerCase() ?? ""}`;
}

/**
 * The field rule that selects this counterparty's rows: its branch and account number, else its document. A masked account
 * number says little, so the document goes with it when there is one. Null when what is known is too little for a rule.
 */
export function counterpartyRule(cp: Counterparty, opts: CounterpartyOptions = {}): FieldConditions | null {
  const { document, agency, account } = cp;
  const candidates: FieldConditions[] = [];
  if (agency !== null && account !== null) {
    const both = { branch: agency, account_number: account };
    if (account.includes("*") && document !== null) candidates.push({ document, ...both });
    candidates.push(both);
  } else if (document !== null && !document.includes("*") && !opts.ownDocuments?.has(digits(document))) {
    candidates.push({ document });
  }
  for (const candidate of candidates) {
    const read = readConditions(candidate);
    if (read.ok) return read.conditions;
  }
  return null;
}
