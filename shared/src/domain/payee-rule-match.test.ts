import { describe, expect, it } from "bun:test";

import { NO_BANK_FIELDS, type BankFields } from "./field-rule";
import { inWinningOrder, payeeRuleKey, pickRule, type PayeeRule } from "./payee-rule-match";

const rule = (
  id: string,
  matchType: PayeeRule["match_type"],
  condition: string,
  createdAt?: string,
): PayeeRule & { id: string } => ({ id, match_type: matchType, condition, created_at: createdAt });

const row = (text: string, bankFields: Partial<BankFields>) => ({ text, bank_fields: { ...NO_BANK_FIELDS, ...bankFields } });
/** A row with nothing but its text. */
const plain = (text: string) => ({ text, bank_fields: null });

/** A company paying by PIX. */
const fromCompany = row("Pix recebido ANA SOUZA LTDA", { source: "bank", direction: "payer", document: "11222333000181", document_type: "cnpj" });
/** Two transfers of one day that the text alone cannot tell apart. */
const toItau = row("Pix enviado - ANA SOUZA", { source: "file", direction: "receiver", branch: "9395", account_number: "109466" });
const toNubank = row("Pix enviado - Ana souza", { source: "file", direction: "receiver", branch: "0001", account_number: "57930417" });

const cnpj = rule("cnpj", "field", '{"document":"11222333000181","direction":"payer"}');
const ana = rule("ana", "contains", "ANA", "2026-01-01T00:00:00Z");
const itau = rule("itau", "field", '{"account_number":"109466"}', "2026-02-01T00:00:00Z");
const nubank = rule("nubank", "field", '{"branch":"0001","account_number":"57930417"}', "2026-02-02T00:00:00Z");

describe("pickRule", () => {
  it("a field rule (the CNPJ) beats a text rule that also matches", () => {
    expect(pickRule([ana, cnpj], fromCompany)).toBe(cnpj);
  });

  it("tells the same-day Itaú and Nubank transfers apart by account", () => {
    const rules = [ana, itau, nubank];
    expect(pickRule(rules, toItau)).toBe(itau);
    expect(pickRule(rules, toNubank)).toBe(nubank);
  });

  it("falls back to the text rules when the row has no bank fields", () => {
    expect(pickRule([cnpj, itau, ana], plain(fromCompany.text))).toBe(ana);
  });

  it("falls back to the text rules when no field rule holds", () => {
    expect(pickRule([itau, nubank, ana], fromCompany)).toBe(ana);
  });

  it("skips a field rule whose condition does not parse", () => {
    const broken = rule("broken", "field", '{"document":', "2025-01-01T00:00:00Z");
    expect(pickRule([broken, ana], toItau)).toBe(ana);
    expect(pickRule([broken], toItau)).toBeNull();
  });

  it("an old metadata rule holds for no row: what it asked about is not stored", () => {
    const old = rule("old", "metadata", '.counterparty.name == "Ana"');
    expect(pickRule([ana, old], toItau)).toBe(ana);
    expect(pickRule([old], toItau)).toBeNull();
  });

  it("returns null when nothing matches", () => {
    expect(pickRule([itau, rule("x", "is", "Netflix")], row("Padaria", {}))).toBeNull();
    expect(pickRule([], toItau)).toBeNull();
  });

  it("text tiers: is, then starts/ends, then contains (case-insensitive)", () => {
    const contains = rule("c", "contains", "netflix");
    const starts = rule("s", "starts_with", "NETF");
    const ends = rule("e", "ends_with", ".com");
    const is = rule("i", "is", "netflix.com");
    expect(pickRule([contains, starts, is], plain("NETFLIX.COM"))).toBe(is);
    expect(pickRule([contains, starts], plain("NETFLIX.COM"))).toBe(starts);
    expect(pickRule([contains, ends], plain("NETFLIX.COM"))).toBe(ends);
    expect(pickRule([contains], plain("NETFLIX.COM"))).toBe(contains);
  });

  it("ties: a rule that names one party comes before one on what many payments share", () => {
    const fields = { ...NO_BANK_FIELDS, category: "Transfers", operation_type: "PIX", merchant_document: "11222333000181" };
    const rules = [
      { id: "pix", match_type: "field" as const, condition: '{"category":"Transfers","operation_type":"PIX"}' },
      { id: "shop", match_type: "field" as const, condition: '{"merchant_document":"11222333000181"}' },
    ];
    expect(pickRule(rules, { ...plain(""), bank_fields: fields })?.id).toBe("shop");
  });

  it("ties: the narrowest rule, then the oldest", () => {
    const branch = rule("branch", "field", '{"branch":"9395"}', "2025-01-01T00:00:00Z");
    expect(pickRule([branch, itau], toItau)).toBe(itau);
    const both = rule("both", "field", '{"branch":"9395","account_number":"109466"}', "2026-03-01T00:00:00Z");
    expect(pickRule([itau, both], toItau)).toBe(both);
    const narrowed = rule("narrowed", "field", '{"account_number":"109466","source":"file"}', "2026-03-01T00:00:00Z");
    expect(pickRule([itau, narrowed], toItau)).toBe(narrowed);
    const newer = rule("newer", "field", '{"account_number":"109466"}', "2026-03-01T00:00:00Z");
    expect(pickRule([newer, itau], toItau)).toBe(itau);

    const undated = rule("undated", "contains", "ANA");
    const older = rule("older", "contains", "ana", "2020-01-01T00:00:00Z");
    expect(pickRule([undated, older], plain("ANA"))).toBe(older);
    expect(pickRule([rule("a", "contains", "ana"), rule("b", "contains", "ANA")], plain("ana"))?.id).toBe("a");
    expect(pickRule([rule("a", "contains", "ana"), rule("b", "contains", "ana f")], plain("ana f"))?.id).toBe("b");
  });
});

it("uses weight before rule type, falling back to the original order on ties", () => {
  const general = rule("base", "field", '{"merchant_name":"Uber"}');
  const special = { ...rule("food", "contains", "EATS"), weight: 10 };
  const eats = row("UBER EATS", { merchant_name: "UBER" });
  expect(pickRule([general, special], eats)?.id).toBe("food");
  expect(pickRule([general, special], { ...eats, text: "UBER" })?.id).toBe("base");
  expect(pickRule([{ ...general, weight: 10 }, special], eats)?.id).toBe("base");
});

it("gives two spellings of a field rule one key", () => {
  const key = (condition: string) => payeeRuleKey({ match_type: "field", condition });
  expect(key('{"direction":"payer","document":"11.222.333/0001-81"}')).toBe(key('{"document":"11222333000181","direction":"payer"}'));
  expect(key('{"name":"ANA"}')).toBe(key('{"name":"Ana"}'));
  expect(key('{"name":"ANA"}')).not.toBe(key('{"merchant_name":"ANA"}'));
});

it("lists rules in the order they win", () => {
  const rules = [ana, itau, nubank, { ...rule("heavy", "contains", "x"), weight: 1 }];
  expect(inWinningOrder(rules).map((r) => r.id)).toEqual(["heavy", "nubank", "itau", "ana"]);
});
