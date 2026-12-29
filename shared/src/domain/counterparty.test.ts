import { describe, expect, it } from "bun:test";

import { counterpartyKey, counterpartyOf, counterpartyRule, ownDocuments } from "./counterparty";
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
