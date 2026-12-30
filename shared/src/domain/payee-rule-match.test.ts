import { describe, expect, it } from "bun:test";

import { NO_BANK_FIELDS, type BankFields } from "./field-rule";
import { inWinningOrder, payeeMatcher, payeeRuleKey, pickRule, typedRuleHolds, type PayeeRule } from "./payee-rule-match";

const rule = (
  id: string,
  matchType: PayeeRule["match_type"],
  condition: string,
  createdAt?: string,
): PayeeRule & { id: string } => ({ id, match_type: matchType, condition, created_at: createdAt });

const row = (text: string, bankFields: Partial<BankFields>, metadata: unknown = null) => ({ ...plain(text), bank_fields: { ...NO_BANK_FIELDS, ...bankFields }, metadata });
/** A row with nothing but its text. */
const plain = (text: string) => ({ text, bank_fields: null, metadata: null, kept: null });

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

  it("an old metadata rule reads the row's JSON, and holds for no row without it", () => {
    const old = rule("old", "metadata", '.counterparty.name == "Ana"');
    expect(pickRule([ana, old], { ...toItau, metadata: { counterparty: { name: "Ana" } } })).toBe(old);
    expect(pickRule([ana, old], { ...toItau, metadata: { counterparty: { name: "Bia" } } })).toBe(ana);
    expect(pickRule([old], toItau)).toBeNull();
    expect(pickRule([rule("broken", "metadata", ".counterparty ==")], { ...toItau, metadata: {} })).toBeNull();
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

describe("an old expression among field rules of equal weight", () => {
  const json = { a: "1", b: "2", category: "Food" };
  const paid = row("Pix ANA", { document: "11222333000181", category: "Food" }, json);
  const old = (id: string, length: number, createdAt?: string) => rule(id, "metadata", '.a == "1"'.padEnd(length), createdAt);
  /** A field rule converted from an expression of this length. */
  const converted = (id: string, condition: string, length: number, createdAt?: string) => ({ ...rule(id, "field", condition, createdAt), old_condition: '.b == "2"'.padEnd(length) });
  const narrow = '{"document":"11222333000181"}';
  const wide = '{"category":"Food"}';

  it("the longest expression wins, a converted rule by the one it was converted from; then the oldest", () => {
    expect(pickRule([old("old", 30), converted("new", narrow, 20)], paid)?.id).toBe("old");
    expect(pickRule([old("old", 30), converted("new", wide, 40)], paid)?.id).toBe("new");
    expect(pickRule([old("old", 30, "2026-02-01T00:00:00Z"), converted("new", wide, 30, "2026-01-01T00:00:00Z")], paid)?.id).toBe("new");
    expect(pickRule([old("short", 20), old("long", 30)], paid)?.id).toBe("long");
  });

  it("converted rules keep the order of their expressions, whether or not an old one holds too", () => {
    const rules = [converted("narrow", narrow, 10), converted("wide", wide, 30), old("old", 20)];
    for (const order of [rules, [...rules].reverse()]) {
      expect(pickRule(order, paid)?.id).toBe("wide");
      expect(pickRule(order, { ...paid, metadata: { ...json, a: "2" } })?.id).toBe("wide");
      expect(pickRule(order.filter((r) => r.id !== "old"), paid)?.id).toBe("wide");
    }
  });

  it("a field rule that never was an expression is placed by how narrow it is, and changes nothing among the others", () => {
    const written = rule("written", "field", wide, "2026-05-01T00:00:00Z");
    const both = rule("both", "field", '{"document":"11222333000181","category":"Food"}');
    expect(pickRule([written, converted("new", narrow, 10)], paid)?.id).toBe("new");
    expect(pickRule([both, converted("new", narrow, 400)], paid)?.id).toBe("both");
    // An expression that says what a field rule can say is as narrow as that rule.
    const oldNarrow = rule("oldNarrow", "metadata", '.paymentData.receiver.documentNumber.value == "11.222.333/0001-81"');
    const sent = { ...paid, metadata: { ...json, paymentData: { receiver: { documentNumber: { value: "11.222.333/0001-81" } } } } };
    expect(pickRule([written, oldNarrow], sent)?.id).toBe("oldNarrow");
    // Any other comes after a rule that names one party, before the rest.
    expect(pickRule([written, old("old", 20)], paid)?.id).toBe("old");
    expect(pickRule([rule("party", "field", narrow), old("old", 20)], paid)?.id).toBe("party");
    // The wide one wins among the converted; the written one does not let the narrow one past it.
    const converts = [converted("narrow", narrow, 10), converted("wideOld", '{"category":"Food","payment_method":"PIX"}', 30)];
    const pix = { ...paid, bank_fields: { ...paid.bank_fields, payment_method: "PIX" } };
    expect(pickRule([...converts, written], pix)?.id).toBe("wideOld");
  });

  it("a text rule comes last, and weight before all", () => {
    const written = rule("written", "field", wide);
    expect(pickRule([ana, old("old", 20)], paid)?.id).toBe("old");
    expect(pickRule([{ ...ana, weight: 1 }, old("old", 20), written], paid)?.id).toBe("ana");
    expect(pickRule([{ ...written, weight: 1 }, old("old", 20)], paid)?.id).toBe("written");
  });

  it("lists rules in the order they win", () => {
    const rules = [ana, old("old", 20), converted("narrow", narrow, 10), converted("wide", wide, 30), { ...rule("heavy", "contains", "x"), weight: 1 }];
    expect(inWinningOrder(rules).map((r) => r.id)).toEqual(["heavy", "wide", "old", "narrow", "ana"]);
  });
});

describe("a rule converted from an expression", () => {
  const sent = (value: string) => ({ paymentData: { receiver: { documentNumber: { value } } } });
  const expression = '.paymentData.receiver.documentNumber.value == "11.222.333/0001-81"';
  const converted = { ...rule("converted", "field", '{"document":"11222333000181","direction":"receiver"}'), old_condition: expression };
  const written = { ...converted, id: "written", old_condition: null };
  const document = { source: "bank", direction: "receiver", document: "11222333000181" } as const;

  it("holds for the rows the expression holds for, whatever their fields say", () => {
    const same = row("PIX", document, sent("11.222.333/0001-81"));
    const respelled = row("PIX", document, sent("11222333000181"));
    const unknownParty = row("PIX", { source: "bank" }, sent("11.222.333/0001-81"));
    expect([same, respelled, unknownParty].map((r) => pickRule([converted], r)?.id)).toEqual(["converted", undefined, "converted"]);
    expect([same, respelled, unknownParty].map((r) => pickRule([written], r)?.id)).toEqual(["written", "written", undefined]);
  });

  it("holds for no row without JSON, as the expression did, also when the text alone gives the fields", () => {
    expect(pickRule([converted], row("PIX", document))).toBeNull();
    expect(pickRule([written], row("PIX", document))?.id).toBe("written");
  });

  it("without the JSON is judged by the same expression over the typed columns, never by its looser fields", () => {
    const side = (value: string) => ({ name: null, documentNumber: { value }, branchNumber: null, accountNumber: null, routingNumber: null, routingNumberISPB: null });
    const kept = (value: string) => ({
      description: null, category: null, operationType: null, merchant: { name: null, cnpj: null }, counterparty: null,
      paymentData: { paymentMethod: null, payer: null, receiver: side(value) },
    });
    const winner = (rule: PayeeRule & { id: string }, value: string, fields: object) => payeeMatcher([rule], typedRuleHolds)({ ...row("PIX", fields), kept: kept(value) })?.id;
    expect(winner(converted, "11.222.333/0001-81", { source: "bank" })).toBe("converted");
    expect(winner(converted, "11222333000181", document)).toBeUndefined();
    expect(winner(converted, "11.222.333/0001-**", document)).toBeUndefined();
    // Written in the field form: what is visible in both has to agree, as before.
    expect(winner(written, "112223330001**", { ...document, document: "112223330001**" })).toBe("written");
    expect(payeeMatcher([converted], typedRuleHolds)(row("PIX", document))).toBeNull();
  });
});
