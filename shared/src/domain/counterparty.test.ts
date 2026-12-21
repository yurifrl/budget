import { describe, expect, it } from "bun:test";
import { evaluateMatch, parseMatchExpression, type MatchExpr } from "./metadata-match";
import {
  counterpartyKey,
  counterpartyOf,
  counterpartyRules,
  ownDocuments,
  type Counterparty,
} from "./counterparty";

const pluggyInflow = {
  description: "Pix recebido YURI FREIRE LIMA LTDA",
  paymentData: {
    payer: {
      name: "YURI FREIRE LIMA LTDA",
      branchNumber: "0001",
      accountNumber: "03113242-4",
      routingNumber: "301",
      documentNumber: { type: "CNPJ", value: "54.066.665/0001-27" },
    },
    receiver: {
      name: null,
      branchNumber: null,
      accountNumber: null,
      documentNumber: { type: "CPF", value: "397.004.978-44" },
    },
    paymentMethod: "PIX",
  },
};

const pluggyNoAgencyAccount = {
  ...pluggyInflow,
  paymentData: {
    ...pluggyInflow.paymentData,
    payer: {
      ...pluggyInflow.paymentData.payer,
      branchNumber: null,
      accountNumber: null,
    },
  },
};

const statementRow = {
  source: "contabilizei",
  description: "Pix enviado - Yuri freire lima\n397.***.***-44\nAgência: 0001 / Conta: 57930417",
  counterparty: {
    name: "Yuri freire lima",
    document: "397.***.***-44",
    agency: "0001",
    account: "57930417",
  },
};

const textOnly =
  "Pix enviado - YURI FREIRE LIMA\r\n397.***.***-44\r\nAgência: 9395 / Conta: 00109466";

function parsedExpr(rule: string | null): MatchExpr {
  expect(rule).not.toBeNull();
  const parsed = parseMatchExpression(rule ?? "");
  expect(parsed.ok).toBe(true);
  if (!parsed.ok) throw new Error(`metadata rule did not parse: ${parsed.error}`);
  return parsed.expr;
}

function metadataMatches(rule: string | null, data: unknown): boolean {
  return evaluateMatch(parsedExpr(rule), data);
}

describe("counterpartyOf", () => {
  it("reads the payer of a Pluggy inflow and groups it by agency and account", () => {
    const cp = counterpartyOf(pluggyInflow, { amountSign: 1 });
    expect(cp).toEqual({
      document: "54.066.665/0001-27",
      agency: "0001",
      account: "03113242-4",
      name: "YURI FREIRE LIMA LTDA",
    });
    expect(counterpartyKey(cp!)).toBe("acct:1/31132424");
  });

  it("falls back to the unmasked document when the Pluggy payer has no agency/account", () => {
    const cp = counterpartyOf(pluggyNoAgencyAccount, { amountSign: 1 });
    expect(cp).toEqual({
      document: "54.066.665/0001-27",
      agency: null,
      account: null,
      name: "YURI FREIRE LIMA LTDA",
    });
    expect(counterpartyKey(cp!)).toBe("doc:54066665000127");
  });

  it("reads the receiver of a Pluggy outflow", () => {
    const cp = counterpartyOf(pluggyInflow, { amountSign: -1 });
    expect(cp).toEqual({
      document: "397.004.978-44",
      agency: null,
      account: null,
      name: null,
    });
    expect(counterpartyKey(cp!)).toBe("doc:39700497844");
  });

  it("reads the counterparty of a statement row", () => {
    const cp = counterpartyOf(statementRow, { amountSign: -1 });
    expect(cp).toEqual({
      document: "397.***.***-44",
      agency: "0001",
      account: "57930417",
      name: "Yuri freire lima",
    });
    expect(counterpartyKey(cp!)).toBe("acct:1/57930417");
  });

  it("falls back to the row text for agency and account", () => {
    const cp = counterpartyOf(null, { amountSign: -1, text: textOnly });
    expect(cp).toEqual({
      document: null,
      agency: "9395",
      account: "00109466",
      name: null,
    });
    expect(counterpartyKey(cp!)).toBe("acct:9395/109466");
  });

  it("falls back to metadata.description when opts.text has no match", () => {
    const cp = counterpartyOf({ description: textOnly }, { amountSign: -1 });
    expect(cp).toEqual({
      document: null,
      agency: "9395",
      account: "00109466",
      name: null,
    });
  });

  it("keeps name null when only text supplies agency and account", () => {
    const row = {
      paymentData: {
        payer: {
          name: "Someone",
          branchNumber: null,
          accountNumber: null,
          documentNumber: { value: null },
        },
      },
    };
    expect(counterpartyOf(row, { amountSign: 1, text: textOnly })).toEqual({
      document: null,
      agency: "9395",
      account: "00109466",
      name: null,
    });
  });

  it("returns null when no document, agency or account was found", () => {
    expect(counterpartyOf(null, { amountSign: 1 })).toBeNull();
    expect(
      counterpartyOf({ paymentData: { payer: { name: "Only name" } } }, { amountSign: 1 }),
    ).toBeNull();
    expect(counterpartyOf(null, { amountSign: 1, text: "Pix enviado sem conta" })).toBeNull();
  });

  it("never throws on junk input", () => {
    const junk = [undefined, null, 42, "not metadata", ["array"], { counterparty: 3, paymentData: "nope" }];
    for (const value of junk) {
      expect(() => counterpartyOf(value, { amountSign: 1 })).not.toThrow();
      expect(counterpartyOf(value, { amountSign: 1 })).toBeNull();
    }
  });
});

describe("counterpartyKey", () => {
  it("gives different keys to the 57930417 and 00109466 rows", () => {
    const statement = counterpartyOf(statementRow, { amountSign: -1 })!;
    const text = counterpartyOf(null, { amountSign: -1, text: textOnly })!;
    expect(counterpartyKey(statement)).toBe("acct:1/57930417");
    expect(counterpartyKey(text)).toBe("acct:9395/109466");
    expect(counterpartyKey(statement)).not.toBe(counterpartyKey(text));
  });

  it("strips leading zeros and non-digits from agency and account", () => {
    expect(
      counterpartyKey({ document: null, agency: "0001", account: "00109466", name: null }),
    ).toBe("acct:1/109466");
  });

  it("gives the same key to agency/account spellings of one account", () => {
    const cp = (agency: string, account: string): Counterparty => ({
      document: null,
      agency,
      account,
      name: null,
    });
    expect(counterpartyKey(cp("0001", "05793041-7"))).toBe("acct:1/57930417");
    expect(counterpartyKey(cp("0001", "57930417"))).toBe("acct:1/57930417");
    expect(counterpartyKey(cp("1", "5793041-7"))).toBe("acct:1/57930417");
    expect(counterpartyKey(cp("0001", "05793041-7"))).toBe(
      counterpartyKey(cp("0001", "57930417")),
    );
    expect(counterpartyKey(cp("0001", "05793041-7"))).toBe(
      counterpartyKey(cp("1", "5793041-7")),
    );
  });

  it("gives the same key to a Pluggy accountNumber with and without punctuation and zeros", () => {
    const cp = (account: string): Counterparty => ({
      document: null,
      agency: "0001",
      account,
      name: null,
    });
    expect(counterpartyKey(cp("03113242-4"))).toBe("acct:1/31132424");
    expect(counterpartyKey(cp("31132424"))).toBe("acct:1/31132424");
    expect(counterpartyKey(cp("03113242-4"))).toBe(counterpartyKey(cp("31132424")));
  });

  it("ignores a masked document and falls back to the lowercased trimmed name", () => {
    const cp: Counterparty = {
      document: "397.***.***-44",
      agency: null,
      account: null,
      name: "  Yuri Freire Lima ",
    };
    expect(counterpartyKey(cp)).toBe("name:yuri freire lima");
  });
});

describe("counterpartyRules", () => {
  it("builds statement rules that parse and match the statement row only", () => {
    const cp = counterpartyOf(statementRow, { amountSign: -1 })!;
    const rules = counterpartyRules(cp, "statement", -1);
    expect(rules.metadata).toBe(
      '.counterparty.agency == "0001" and .counterparty.account == "57930417"',
    );
    expect(rules.text).toEqual({ matchType: "contains", condition: "Conta: 57930417" });
    expect(metadataMatches(rules.metadata, statementRow)).toBe(true);
    expect(metadataMatches(rules.metadata, pluggyInflow)).toBe(false);
    expect(statementRow.description.includes(rules.text!.condition)).toBe(true);
    expect(textOnly.includes(rules.text!.condition)).toBe(false);
  });

  it("builds Pluggy payer rules that parse and match the inflow row only", () => {
    const cp = counterpartyOf(pluggyInflow, { amountSign: 1 })!;
    const rules = counterpartyRules(cp, "pluggy", 1);
    expect(rules.metadata).toBe(
      '.paymentData.payer.branchNumber == "0001" and .paymentData.payer.accountNumber == "03113242-4"',
    );
    expect(rules.text).toEqual({ matchType: "contains", condition: "Conta: 03113242-4" });
    expect(metadataMatches(rules.metadata, pluggyInflow)).toBe(true);
    expect(metadataMatches(rules.metadata, statementRow)).toBe(false);
  });

  it("builds a statement document rule when agency and account are absent", () => {
    const cp: Counterparty = {
      document: "54.066.665/0001-27",
      agency: null,
      account: null,
      name: null,
    };
    const rules = counterpartyRules(cp, "statement", -1);
    expect(rules.metadata).toBe('.counterparty.document == "54.066.665/0001-27"');
    expect(rules.text).toBeNull();
    const row = { counterparty: { document: "54.066.665/0001-27" } };
    expect(metadataMatches(rules.metadata, row)).toBe(true);
  });

  it("builds Pluggy payer document rules when agency and account are absent", () => {
    const cp = counterpartyOf(pluggyNoAgencyAccount, { amountSign: 1 })!;
    const rules = counterpartyRules(cp, "pluggy", 1);
    expect(rules.metadata).toBe(
      '.paymentData.payer.documentNumber.value == "54.066.665/0001-27"',
    );
    expect(rules.text).toBeNull();
    expect(metadataMatches(rules.metadata, pluggyNoAgencyAccount)).toBe(true);
    expect(metadataMatches(rules.metadata, statementRow)).toBe(false);
  });

  it("builds Pluggy receiver document rules for an outflow", () => {
    const cp = counterpartyOf(pluggyInflow, { amountSign: -1 })!;
    const rules = counterpartyRules(cp, "pluggy", -1);
    expect(rules.metadata).toBe(
      '.paymentData.receiver.documentNumber.value == "397.004.978-44"',
    );
    expect(rules.text).toBeNull();
    expect(metadataMatches(rules.metadata, pluggyInflow)).toBe(true);
    expect(metadataMatches(rules.metadata, statementRow)).toBe(false);
  });

  it("builds text-only rules that match the text and not the other bank's text", () => {
    const cp = counterpartyOf(null, { amountSign: -1, text: textOnly })!;
    const rules = counterpartyRules(cp, "statement", -1);
    expect(parsedExpr(rules.metadata)).toBeDefined();
    expect(rules.text).toEqual({ matchType: "contains", condition: "Conta: 00109466" });
    expect(textOnly.includes(rules.text!.condition)).toBe(true);
    expect(statementRow.description.includes(rules.text!.condition)).toBe(false);
  });

  it("returns no metadata or text rule when nothing identifies the counterparty", () => {
    const cp: Counterparty = {
      document: "397.***.***-44",
      agency: null,
      account: null,
      name: "Yuri",
    };
    expect(counterpartyRules(cp, "statement", -1)).toEqual({ metadata: null, text: null });
    expect(counterpartyRules(cp, "pluggy", -1)).toEqual({ metadata: null, text: null });
  });

  it("JSON-escapes raw strings in metadata rules", () => {
    const cp: Counterparty = { document: null, agency: '000"1\\', account: "123", name: null };
    const rules = counterpartyRules(cp, "statement", -1);
    expect(rules.metadata).toBe(
      '.counterparty.agency == "000\\"1\\\\" and .counterparty.account == "123"',
    );
    const row = { counterparty: { agency: '000"1\\', account: "123" } };
    expect(metadataMatches(rules.metadata, row)).toBe(true);
  });
});

describe("own documents", () => {
  const ownTransfer = {
    paymentData: {
      payer: { documentNumber: { value: "397.004.978-44" } },
      receiver: { documentNumber: { value: "397.004.978-44" } },
    },
  };

  it("collects the own-side document of Pluggy inflows and outflows, ignoring statements", () => {
    const own = ownDocuments([
      { metadata: ownTransfer, amount: 1000, account_id: "a1" },
      { metadata: ownTransfer, amount: -1000, account_id: "a2" },
      { metadata: statementRow, amount: -500, account_id: "a1" },
    ]);
    expect([...own]).toEqual(["39700497844"]);
  });

  it("gives no key to a doc-only counterparty that is an own document", () => {
    const own = ownDocuments([{ metadata: ownTransfer, amount: 1000, account_id: "a1" }]);
    const cp = counterpartyOf(ownTransfer, { amountSign: -1 })!;
    expect(counterpartyKey(cp, { ownDocuments: own })).toBeNull();
  });

  it("keeps third-party documents and agency/account keys", () => {
    const own = new Set(["39700497844"]);
    const cp = counterpartyOf(pluggyInflow, { amountSign: 1 })!;
    expect(counterpartyKey(cp, { ownDocuments: own })).toBe("acct:1/31132424");
    const noAcct = counterpartyOf(pluggyNoAgencyAccount, { amountSign: 1 })!;
    expect(counterpartyKey(noAcct, { ownDocuments: own })).toBe("doc:54066665000127");
  });

  it("keeps agency/account precedence even when the document is an own document", () => {
    const cp: Counterparty = {
      document: "397.004.978-44",
      agency: "0001",
      account: "123",
      name: null,
    };
    expect(counterpartyKey(cp, { ownDocuments: new Set(["39700497844"]) })).toBe("acct:1/123");
  });

  it("never emits a metadata rule on an own document", () => {
    const own = new Set(["39700497844"]);
    const cp: Counterparty = {
      document: "397.004.978-44",
      agency: null,
      account: null,
      name: null,
    };
    expect(counterpartyRules(cp, "pluggy", -1, { ownDocuments: own })).toEqual({
      metadata: null,
      text: null,
    });
    expect(counterpartyRules(cp, "statement", -1, { ownDocuments: own })).toEqual({
      metadata: null,
      text: null,
    });
  });
});
