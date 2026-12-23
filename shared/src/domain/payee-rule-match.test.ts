import { describe, expect, it } from "bun:test";

import { pickRule, type PayeeRule } from "./payee-rule-match";

const rule = (
  id: string,
  matchType: PayeeRule["match_type"],
  condition: string,
  createdAt?: string,
): PayeeRule & { id: string } => ({ id, match_type: matchType, condition, created_at: createdAt });

/** A Pluggy transaction: the company paying the owner by PIX. */
const pluggyRow = {
  text: "Pix recebido YURI FREIRE LIMA LTDA",
  metadata: {
    description: "Pix recebido YURI FREIRE LIMA LTDA",
    paymentData: {
      payer: { name: "YURI FREIRE LIMA LTDA", documentNumber: { type: "CNPJ", value: "54.066.665/0001-27" } },
      receiver: { documentNumber: { type: "CPF", value: "397.004.978-44" } },
      paymentMethod: "PIX",
    },
  },
};

/** The same-day pair from the Empresa (Contabilizei) CSV, as the client parser keeps them. */
const csvRow = (name: string, branchAndAccount: string) => {
  const description = `Pix enviado - ${name}\r\n397.***.***-44\r\nAgência: ${branchAndAccount}`;
  return {
    text: description.trim(),
    metadata: { source: "contabilizei", line: 2, columns: { Descrição: description }, description },
  };
};
const toItau = csvRow("YURI FREIRE LIMA", "9395 / Conta: 00109466");
const toNubank = csvRow("Yuri freire lima", "0001 / Conta: 57930417");

const cnpj = rule("cnpj", "metadata", '.paymentData.payer.documentNumber.value == "54.066.665/0001-27"');
const yuri = rule("yuri", "contains", "YURI", "2026-01-01T00:00:00Z");
const itau = rule("itau", "metadata", '.description | test("Conta: 00109466")', "2026-02-01T00:00:00Z");
const nubank = rule("nubank", "metadata", '.description | test("Agência: 0001 / Conta: 57930417")', "2026-02-02T00:00:00Z");

describe("pickRule", () => {
  it("a metadata rule (the CNPJ) beats a text rule that also matches", () => {
    expect(pickRule([yuri, cnpj], pluggyRow)).toBe(cnpj);
  });

  it("tells the same-day Itaú and Nubank transfers apart by account line", () => {
    const rules = [yuri, itau, nubank];
    expect(pickRule(rules, toItau)).toBe(itau);
    expect(pickRule(rules, toNubank)).toBe(nubank);
  });

  it("falls back to the text rules when the row has no metadata", () => {
    expect(pickRule([cnpj, itau, yuri], { text: pluggyRow.text, metadata: null })).toBe(yuri);
  });

  it("falls back to the text rules when no metadata rule holds", () => {
    expect(pickRule([itau, nubank, yuri], pluggyRow)).toBe(yuri);
  });

  it("skips a metadata rule whose condition does not parse", () => {
    const broken = rule("broken", "metadata", ".description | test(", "2025-01-01T00:00:00Z");
    expect(pickRule([broken, yuri], toItau)).toBe(yuri);
    expect(pickRule([broken], toItau)).toBeNull();
  });

  it("returns null when nothing matches", () => {
    expect(pickRule([itau, rule("x", "is", "Netflix")], { text: "Padaria", metadata: {} })).toBeNull();
    expect(pickRule([], toItau)).toBeNull();
  });

  it("text tiers: is, then starts/ends, then contains (case-insensitive)", () => {
    const contains = rule("c", "contains", "netflix");
    const starts = rule("s", "starts_with", "NETF");
    const ends = rule("e", "ends_with", ".com");
    const is = rule("i", "is", "netflix.com");
    expect(pickRule([contains, starts, is], { text: "NETFLIX.COM", metadata: null })).toBe(is);
    expect(pickRule([contains, starts], { text: "NETFLIX.COM", metadata: null })).toBe(starts);
    expect(pickRule([contains, ends], { text: "NETFLIX.COM", metadata: null })).toBe(ends);
    expect(pickRule([contains], { text: "NETFLIX.COM", metadata: null })).toBe(contains);
  });

  it("ties: the longest condition, then the oldest rule", () => {
    const short = rule("short", "metadata", '.source == "contabilizei"', "2025-01-01T00:00:00Z");
    expect(pickRule([short, itau], toItau)).toBe(itau);

    const newer = rule("newer", "metadata", '.description | test("Conta: 00109466")', "2026-03-01T00:00:00Z");
    expect(pickRule([newer, itau], toItau)).toBe(itau);

    const undated = rule("undated", "contains", "YURI");
    const older = rule("older", "contains", "yuri", "2020-01-01T00:00:00Z");
    expect(pickRule([undated, older], { text: "YURI", metadata: null })).toBe(older);
    expect(pickRule([rule("a", "contains", "yuri"), rule("b", "contains", "YURI")], { text: "yuri", metadata: null })?.id).toBe("a");
    expect(pickRule([rule("a", "contains", "yuri"), rule("b", "contains", "yuri f")], { text: "yuri f", metadata: null })?.id).toBe("b");
  });
});

it("uses weight before rule type, falling back to the original order on ties", () => {
  const general = rule("base", "metadata", '.merchant == "Uber"');
  const special = { ...rule("food", "contains", "EATS"), weight: 10 };
  const row = { text: "UBER EATS", metadata: { merchant: "Uber" } };
  expect(pickRule([general, special], row)?.id).toBe("food");
  expect(pickRule([general, special], { ...row, text: "UBER" })?.id).toBe("base");
  expect(pickRule([{ ...general, weight: 10 }, special], row)?.id).toBe("base");
});
