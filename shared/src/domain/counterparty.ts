/**
 * Who the other party of a bank row is, so the app can group "looks like a
 * transfer" rows by counterparty and save a rule for that group.
 *
 * Where the counterparty comes from:
 * 1. an imported statement row: `metadata.counterparty` ({ name, document,
 *    agency, account });
 * 2. a Pluggy raw row: `metadata.paymentData.payer` when money comes in
 *    (amountSign 1) and `.receiver` when it goes out (amountSign -1):
 *    `documentNumber.value`, `branchNumber`, `accountNumber`, `name`;
 * 3. the text (`opts.text`, then `metadata.description`):
 *    `Agência: 0001 / Conta: 123` fills agency and account only; name and
 *    document stay null.
 * Returns null when none of document, agency or account was found.
 *
 * Own documents: a person's own transfers between their accounts carry their
 * own document on the counterparty side and on their own side (receiver on an
 * inflow, payer on an outflow). `ownDocuments(rows)` collects the documents
 * seen on the own side across the rows (plus a document that is the
 * counterparty of rows in two or more accounts and appears on an own side).
 * Passing them as `opts.ownDocuments` makes `counterpartyKey` return null for
 * a doc-only counterparty that is one of them, and stops `counterpartyRules`
 * from emitting a document rule; agency + account keys/rules are unaffected.
 *
 * `counterpartyKey` precedence:
 * 1. agency + account, when both are present:
 *    `acct:<digits(agency)>/<digits(account)>`;
 * 2. an unmasked document (no "*"): `doc:<digits(document)>` (or null when it
 *    is one of `opts.ownDocuments`);
 * 3. the trimmed, lowercased name: `name:<name>`.
 * `digits` keeps only 0-9 and strips leading zeros, keeping at least one
 * digit ("0001" and "1" are the same agency; "00109466" and "109466" the same
 * account).
 */

export type Counterparty = {
  document: string | null;
  agency: string | null;
  account: string | null;
  name: string | null;
};

/** The row facts `ownDocuments` reads: bank metadata, signed amount and budget account. */
export type OwnDocumentRow = {
  metadata: unknown;
  amount: number;
  account_id?: string | null;
};

/** How the counterparty helpers learn the person's own documents. */
export type CounterpartyOptions = {
  ownDocuments?: ReadonlySet<string>;
};

const TEXT_ACCOUNT_RE = /Ag[êe]ncia:\s*(\d+)\s*\/\s*Conta:\s*([\d-]+)/i;

function field(source: unknown, key: string): unknown {
  if (typeof source !== "object" || source === null || Array.isArray(source)) return null;
  try {
    return (source as Record<string, unknown>)[key];
  } catch {
    return null;
  }
}

function asString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

function isPresent(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function fromText(text: unknown): { agency: string; account: string } | null {
  if (typeof text !== "string") return null;
  const match = TEXT_ACCOUNT_RE.exec(text);
  if (!match) return null;
  const agency = match[1];
  const account = match[2];
  return agency !== undefined && account !== undefined ? { agency, account } : null;
}

function digits(value: string): string {
  return value.replace(/\D+/g, "").replace(/^0+(?=\d)/, "");
}

function documentValue(side: unknown): string | null {
  const raw = asString(field(field(side, "documentNumber"), "value"));
  if (raw === null || raw.includes("*")) return null;
  const normalized = digits(raw);
  return normalized === "" ? null : normalized;
}

/**
 * The person's own documents, derived from the rows themselves. In the Pluggy
 * raw shape each row carries both sides: the own side is `receiver` on an
 * inflow (amount >= 0) and `payer` on an outflow. Statement rows have no own
 * side and add nothing here.
 */
export function ownDocuments(rows: readonly OwnDocumentRow[]): Set<string> {
  const own = new Set<string>();
  for (const row of rows) {
    const paymentData = field(row.metadata, "paymentData");
    if (paymentData === null) continue;
    const ownSide = row.amount >= 0 ? "receiver" : "payer";
    const ownDoc = documentValue(field(paymentData, ownSide));
    if (ownDoc !== null) own.add(ownDoc);
  }
  return own;
}

export function counterpartyOf(
  metadata: unknown,
  opts: { amountSign: 1 | -1; text?: string | null },
): Counterparty | null {
  try {
    const amountSign = opts?.amountSign === 1 ? 1 : -1;
    const statement = field(metadata, "counterparty");
    let document = asString(field(statement, "document"));
    let agency = asString(field(statement, "agency"));
    let account = asString(field(statement, "account"));
    let name = asString(field(statement, "name"));

    if (!document && !agency && !account) {
      const side = field(field(metadata, "paymentData"), amountSign === 1 ? "payer" : "receiver");
      if (side !== null) {
        document = asString(field(field(side, "documentNumber"), "value"));
        agency = asString(field(side, "branchNumber"));
        account = asString(field(side, "accountNumber"));
        name = asString(field(side, "name"));
      }
    }

    if (!document && !agency && !account) {
      const found = fromText(opts?.text) ?? fromText(field(metadata, "description"));
      if (found) {
        document = null;
        name = null;
        agency = found.agency;
        account = found.account;
      }
    }

    if (!document && !agency && !account) return null;
    return { document, agency, account, name };
  } catch {
    return null;
  }
}

export function counterpartyKey(
  cp: Counterparty,
  opts: CounterpartyOptions = {},
): string | null {
  const agency = isPresent(cp.agency) ? cp.agency : null;
  const account = isPresent(cp.account) ? cp.account : null;
  if (agency !== null && account !== null) {
    return `acct:${digits(agency)}/${digits(account)}`;
  }

  const document = isPresent(cp.document) ? cp.document : null;
  if (document !== null && !document.includes("*")) {
    const docKey = digits(document);
    if (opts.ownDocuments?.has(docKey)) return null;
    return `doc:${docKey}`;
  }

  const name = isPresent(cp.name) ? cp.name.trim().toLowerCase() : "";
  return `name:${name}`;
}

export function counterpartyRules(
  cp: Counterparty,
  shape: "pluggy" | "statement",
  amountSign: 1 | -1,
  opts: CounterpartyOptions = {},
): { metadata: string | null; text: { matchType: "contains"; condition: string } | null } {
  const agency = isPresent(cp.agency) ? cp.agency : null;
  const account = isPresent(cp.account) ? cp.account : null;
  const document = isPresent(cp.document) ? cp.document : null;
  const hasAgencyAccount = agency !== null && account !== null;
  const usableDocument =
    document !== null &&
    !document.includes("*") &&
    !opts.ownDocuments?.has(digits(document))
      ? document
      : null;

  let metadata: string | null = null;
  if (shape === "statement") {
    if (hasAgencyAccount) {
      metadata = `.counterparty.agency == ${JSON.stringify(agency)} and .counterparty.account == ${JSON.stringify(account)}`;
    } else if (usableDocument !== null) {
      metadata = `.counterparty.document == ${JSON.stringify(usableDocument)}`;
    }
  } else {
    const side = amountSign === 1 ? "payer" : "receiver";
    if (hasAgencyAccount) {
      metadata = `.paymentData.${side}.branchNumber == ${JSON.stringify(agency)} and .paymentData.${side}.accountNumber == ${JSON.stringify(account)}`;
    } else if (usableDocument !== null) {
      metadata = `.paymentData.${side}.documentNumber.value == ${JSON.stringify(usableDocument)}`;
    }
  }

  const text = hasAgencyAccount
    ? { matchType: "contains" as const, condition: `Conta: ${account}` }
    : null;

  return { metadata, text };
}
