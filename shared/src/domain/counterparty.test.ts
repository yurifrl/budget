import { describe, expect, it } from "bun:test";

import { asksOwnDocumentOnly, counterpartyKey, counterpartyOf, counterpartyRule, isOwnDocument, ownDocuments } from "./counterparty";
import { fieldRuleHolds, NO_BANK_FIELDS, type BankFields } from "./field-rule";

const row = (fields: Partial<BankFields>): BankFields => ({ ...NO_BANK_FIELDS, ...fields });
const company = row({
  source: "bank",
  direction: "payer",
  name: "ACME LTDA",
  document: "11222333000181",
  document_type: "cnpj",
  branch: "0001",
  account_number: "3113242-4",
  own_document: "52998224725",
});

describe("counterpartyOf", () => {
  it("is the other party of the bank fields", () => {
    expect(counterpartyOf(company)).toEqual({ document: "11222333000181", agency: "0001", account: "3113242-4", name: "ACME LTDA" });
  });

  it("falls back to the account the text spells out", () => {
    const text = "Pix enviado - ANA\r\nAgência: 9395 / Conta: 00109466";
    expect(counterpartyOf(NO_BANK_FIELDS, text)).toEqual({ document: null, agency: "9395", account: "00109466", name: null });
    expect(counterpartyOf(null, text)).not.toBeNull();
  });

  it("is null when only a name, or nothing, is known", () => {
    expect(counterpartyOf(row({ name: "ANA" }))).toBeNull();
    expect(counterpartyOf(null, "UBER *TRIP")).toBeNull();
  });
});

describe("counterpartyKey", () => {
  const cp = { document: null, agency: null, account: null, name: null };
  it("is agency and account, else an unmasked document, else the name", () => {
    expect(counterpartyKey(counterpartyOf(company)!)).toBe("acct:1/31132424");
    expect(counterpartyKey({ ...cp, agency: "9395", account: "00109466" })).toBe("acct:9395/109466");
    expect(counterpartyKey({ ...cp, document: "11222333000181", name: "x" })).toBe("doc:11222333000181");
    expect(counterpartyKey({ ...cp, document: "***456789**", name: " Ana " })).toBe("name:ana");
  });

  it("is null for a document that is the person's own", () => {
    const own = ownDocuments([company, row({ own_document: "***456789**" })]);
    expect([...own]).toEqual(["52998224725"]);
    expect(counterpartyKey({ ...cp, document: "52998224725" }, { ownDocuments: own })).toBeNull();
    expect(counterpartyRule({ ...cp, document: "52998224725" }, { ownDocuments: own })).toBeNull();
  });

  it("is null for a document known to be the person's own, also as a masked one", () => {
    const own = ownDocuments([], ["052.998.224-72", "***982247**"]);
    expect(counterpartyKey({ ...cp, document: "05299822472" }, { ownDocuments: own })).toBeNull();
    expect(counterpartyKey({ ...cp, document: "***982247**", name: "Ana" }, { ownDocuments: own })).toBeNull();
    expect(counterpartyKey({ ...cp, document: "***456789**", name: "Ana" }, { ownDocuments: own })).toBe("name:ana");
    expect(counterpartyKey({ ...cp, document: "***982247**", agency: "1", account: "2" }, { ownDocuments: own })).toBe("acct:1/2");
  });

  it("knows an own document by the digits it shows, and a rule on nothing else", () => {
    const own = ["52998224725"];
    expect([isOwnDocument("529.982.247-25", own), isOwnDocument("***.982.247-**", own), isOwnDocument("***.982.***-**", own), isOwnDocument("11144477735", own), isOwnDocument(null, own)]).toEqual([true, true, false, false, false]);
    expect(asksOwnDocumentOnly({ document: "52998224725", name: "Ana", direction: "payer" }, own)).toBe(true);
    for (const more of [{ bank: "341" }, { branch: "9395" }, { account_number: "1-2" }]) expect(asksOwnDocumentOnly({ document: "52998224725", ...more }, own)).toBe(false);
    expect(asksOwnDocumentOnly({ name: "Ana" }, own)).toBe(false);
  });
});

describe("counterpartyRule", () => {
  it("asks for branch and account number, and holds for the row it came from", () => {
    const rule = counterpartyRule(counterpartyOf(company)!)!;
    expect(rule).toEqual({ branch: "0001", account_number: "3113242-4" });
    expect(fieldRuleHolds(rule, company)).toBe(true);
    expect(fieldRuleHolds(rule, row({ ...company, account_number: "3113243-2" }))).toBe(false);
  });

  it("asks for the document when there is no account", () => {
    expect(counterpartyRule({ document: "11222333000181", agency: null, account: null, name: null })).toEqual({ document: "11222333000181" });
  });

  it("adds the document to a masked account number: two people can share the few digits it shows", () => {
    const masked = { agency: "0001", account: "*****417", name: null };
    expect(counterpartyRule({ ...masked, document: "***456789**" })).toEqual({ document: "***456789**", branch: "0001", account_number: "*****417" });
    expect(counterpartyRule({ ...masked, document: "********844" })).toEqual({ document: "********844", branch: "0001", account_number: "*****417" });
  });

  it("is null when too little is visible", () => {
    expect(counterpartyRule({ document: "***456789**", agency: null, account: null, name: "ANA" })).toBeNull();
    expect(counterpartyRule({ document: null, agency: "0001", account: "******17", name: null })).toBeNull();
  });
});
