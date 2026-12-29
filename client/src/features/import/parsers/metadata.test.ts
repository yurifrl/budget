import { describe, expect, it } from "bun:test";
import * as XLSX from "xlsx";

import { evaluateMatch, parseMatchExpression } from "@shared/domain/metadata-match";

import {
  parseContabilizeiCsv,
  parseImportCsv,
  parseItauExtratoTxt,
  parseItauExtratoXls,
  parseItauFaturaXls,
  parseMappedCsv,
  parseNubankCsv,
  parseStatementFile,
} from "./index";
import type { CsvMapping, StatementMetadata } from "./index";

/**
 * Four rows copied byte-exact from the Empresa account's Contabilizei export
 * (extrato_2026-01-01_2026-12-19.csv): UTF-8 BOM, CRLF everywhere (inside
 * the quoted multi-line descriptions too), NBSP after "R$". The 12/03 pair
 * is two same-day, same-amount PIX to the owner's two personal accounts
 * (Itaú 9395 / 00109466 and Nubank 0001 / 57930417): only the description's
 * account line tells them apart.
 */
const EMPRESA_CSV =
  "\uFEFF" +
  [
    "Data,Lançamento,Descrição,Entrada,Saída,Saldo do dia",
    '30/01/2026,PIX,"Pix enviado - YURI FREIRE LIMA',
    "397.***.***-44",
    'Agência: 9395 / Conta: 00109466",-,"R$\u00A065.000,00","R$\u00A08.460,41"',
    '12/03/2026,PIX,"Pix enviado - YURI FREIRE LIMA',
    "397.***.***-44",
    'Agência: 9395 / Conta: 00109466",-,"R$\u00A03.500,00","-R$\u00A07.000,00"',
    '12/03/2026,PIX,"Pix enviado - Yuri freire lima',
    "397.***.***-44",
    'Agência: 0001 / Conta: 57930417",-,"R$\u00A03.500,00","-R$\u00A07.000,00"',
    '15/01/2026,CARTAO_DEBITO,"Compra Pre-Pago Visa',
    'CONTABILIZEI TECNOLOGIA LCURITIBA     BR",-,"R$\u00A0369,00","-R$\u00A0369,00"',
  ].join("\r\n") +
  "\r\n";

const stmt = (text: string) => ({ bytes: new Uint8Array(), text });

function matches(expression: string, metadata: unknown): boolean {
  const parsed = parseMatchExpression(expression);
  if (!parsed.ok) throw new Error(parsed.error);
  return evaluateMatch(parsed.expr, metadata);
}

function metaOf(row: { metadata?: StatementMetadata } | undefined): StatementMetadata {
  if (!row?.metadata) throw new Error("row has no metadata");
  return row.metadata;
}

describe("statement metadata", () => {
  it("is opt-in: without { metadata: true } rows are unchanged", () => {
    const plain = parseContabilizeiCsv(EMPRESA_CSV);
    const withMeta = parseContabilizeiCsv(EMPRESA_CSV, { metadata: true });
    expect(plain.rows.every((r) => !("metadata" in r) && !("originalLine" in r))).toBe(true);
    expect(withMeta.rows.map(({ metadata: _m, originalLine: _o, ...row }) => row)).toEqual(plain.rows);
    expect(withMeta.errors).toEqual(plain.errors);
    expect(withMeta.skipped).toBe(plain.skipped);
  });

  it("keeps the full Contabilizei description, the columns and the PIX counterparty", () => {
    const { rows, errors } = parseStatementFile("extrato_2026-01-01_2026-12-19.csv", stmt(EMPRESA_CSV), { metadata: true });
    expect(errors).toEqual([]);
    expect(rows).toHaveLength(4);
    const itau = metaOf(rows[0]);
    expect(itau.description).toContain("Conta: 00109466");
    expect(itau.description.split(/\r?\n/)).toEqual([
      "Pix enviado - YURI FREIRE LIMA",
      "397.***.***-44",
      "Agência: 9395 / Conta: 00109466",
    ]);
    expect(itau).toMatchObject({
      source: "contabilizei",
      line: 2,
      type: "PIX",
      counterparty: { name: "YURI FREIRE LIMA", document: "397.***.***-44", agency: "9395", account: "00109466" },
    });
    expect(Object.keys(itau.columns)).toEqual(["Data", "Lançamento", "Descrição", "Entrada", "Saída", "Saldo do dia"]);
    expect(itau.columns["Saída"]).toBe("R$\u00A065.000,00");
    expect(itau.columns["Descrição"]).toBe(itau.description);
    // The card purchase has no PIX parts: every key still there, null.
    expect(metaOf(rows[3]).counterparty).toEqual({ name: null, document: null, agency: null, account: null });
    // JSON only: survives a round trip unchanged.
    expect(JSON.parse(JSON.stringify(itau))).toEqual(itau);
  });

  it("feeds the metadata matcher: the account line tells the same-day pair apart", () => {
    const { rows } = parseContabilizeiCsv(EMPRESA_CSV, { metadata: true });
    const [first, sameDayItau, sameDayNubank] = rows.map(metaOf);
    expect(matches('.description | test("Conta: 00109466")', first)).toBe(true);
    expect(matches('.description | test("Conta: 00109466")', sameDayItau)).toBe(true);
    expect(matches('.description | test("Conta: 00109466")', sameDayNubank)).toBe(false);
    expect(matches('.counterparty.account == "57930417"', sameDayNubank)).toBe(true);
    expect(matches('.columns["Lançamento"] == "PIX"', sameDayNubank)).toBe(true);
  });

  it("covers Nubank conta and fatura (id kept)", () => {
    const conta = parseNubankCsv("Data,Valor,Identificador,Descrição\n2025-06-27,-50.00,abc123,Padaria\n", "conta", { metadata: true });
    expect(conta.rows[0].metadata).toEqual({
      source: "nubank-conta",
      line: 2,
      id: "abc123",
      columns: { Data: "2025-06-27", Valor: "-50.00", Identificador: "abc123", Descrição: "Padaria" },
      description: "Padaria",
    });
    expect(conta.rows[0].importId).toBe("nubank:abc123:2025-06-27:-50000");
    const fatura = parseNubankCsv("date,amount,title\n2025-06-27,10.00,Netflix\n", "fatura", { metadata: true });
    expect(fatura.rows[0].metadata).toMatchObject({ source: "nubank-fatura", id: null, description: "Netflix" });
  });

  it("covers the Itaú TXT (role-named columns, untrimmed cells)", () => {
    const { rows } = parseItauExtratoTxt("17/03/2025;PIX TRANSF ID_A15/03;-2327,00;extra\n", { metadata: true });
    expect(rows[0].payee).toBe("PIX TRANSF ID_A15/03");
    expect(rows[0].metadata).toEqual({
      source: "itau-extrato-txt",
      line: 1,
      columns: { date: "17/03/2025", description: "PIX TRANSF ID_A15/03", amount: "-2327,00", "column 4": "extra" },
      description: "PIX TRANSF ID_A15/03",
    });
  });

  it("covers the Itaú extrato and fatura sheets (header row names the columns)", () => {
    const book = (sheet: (string | number)[][], bookType: "xls" | "xlsx"): Uint8Array => {
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(sheet), "S");
      return new Uint8Array(XLSX.write(wb, { bookType, type: "array" }) as ArrayBuffer);
    };
    const extrato = parseItauExtratoXls(
      book(
        [
          ["Lançamentos", "", "", "", ""],
          ["data", "lançamento", "ag./origem", "valor (R$)", "saldos (R$)"],
          ["13/10/2026", "PIX TRANSF YURI FR13/10", "", 5200, ""],
        ],
        "xls",
      ),
      { metadata: true },
    );
    expect(extrato.rows[0].metadata).toEqual({
      source: "itau-extrato-xls",
      line: 3,
      columns: { data: "13/10/2026", lançamento: "PIX TRANSF YURI FR13/10", "ag./origem": "", "valor (R$)": "5200", "saldos (R$)": "" },
      description: "PIX TRANSF YURI FR13/10",
    });
    const fatura = parseItauFaturaXls(
      book(
        [
          ["", "Cartão", "", "", "", "", "Valor"],
          ["", "Mastercard - final 3537", "", "", "", "", 10],
          ["", "Data", "Lançamento", "Parcelamento", "Valor", "", "Titularidade"],
          ["", "06/10/2026", "Academia Acqua", "Parcela 2 de 12", 249.99, "", "Adicional"],
        ],
        "xlsx",
      ),
      { metadata: true },
    );
    expect(fatura.rows[0].metadata).toMatchObject({
      source: "itau-fatura-xls",
      line: 4,
      card: "*3537",
      description: "Academia Acqua",
      columns: { "column 1": "", Data: "06/10/2026", Parcelamento: "Parcela 2 de 12", Valor: "249.99", "column 6": "" },
    });
  });

  it("covers generic and mapped CSV (repeated headers stay distinct)", () => {
    const generic = parseImportCsv("date,payee,amount,amount\n2025-06-27, Café ,10.00,x\n", { metadata: true });
    expect(generic.rows[0].payee).toBe("Café");
    expect(generic.rows[0].metadata).toEqual({
      source: "csv",
      line: 2,
      columns: { date: "2025-06-27", payee: " Café ", amount: "10.00", "amount (2)": "x" },
      description: " Café ",
    });
    const mapping: CsvMapping = {
      delimiter: ",",
      headerRow: 0,
      columns: { date: 0, payee: 1, memo: -1, outflow: -1, inflow: -1, amount: 2, category: -1 },
      chargePositive: true,
    };
    const mapped = parseMappedCsv("date,payee,amount\n2025-06-27,Nubank,10.00\n", mapping, { metadata: true });
    expect(mapped.rows[0].metadata).toMatchObject({ source: "csv-mapped", line: 2, description: "Nubank" });
  });
});

describe("original line", () => {
  const lines = (rows: readonly { originalLine?: string }[]) => rows.map((r) => r.originalLine);

  it("keeps a CSV record as written, quoted line breaks and all, without its own line break", () => {
    const { rows } = parseContabilizeiCsv(EMPRESA_CSV, { metadata: true });
    expect(rows[0].originalLine).toBe(
      [
        '30/01/2026,PIX,"Pix enviado - YURI FREIRE LIMA',
        "397.***.***-44",
        'Agência: 9395 / Conta: 00109466",-,"R$\u00A065.000,00","R$\u00A08.460,41"',
      ].join("\r\n"),
    );
    for (const row of rows) expect(EMPRESA_CSV).toContain(`${row.originalLine}\r\n`);
  });

  it("covers Nubank, generic, mapped and BOM-led headerless CSV", () => {
    const conta = parseNubankCsv("Data,Valor,Identificador,Descrição\r\n2025-06-27,-50.00,abc123,\"Padaria, centro\"", "conta", { metadata: true });
    expect(lines(conta.rows)).toEqual(['2025-06-27,-50.00,abc123,"Padaria, centro"']);
    const generic = parseImportCsv("date;payee;amount\n\n2025-06-27; Café ;10,00\n2025-06-28;Pão;-2,00\n", { metadata: true });
    expect(lines(generic.rows)).toEqual(["2025-06-27; Café ;10,00", "2025-06-28;Pão;-2,00"]);
    const headerless = parseImportCsv("\uFEFF27/06/2025,Padaria,,,\"10,00\",\n", { metadata: true });
    expect(lines(headerless.rows)).toEqual(['27/06/2025,Padaria,,,"10,00",']);
    const mapping: CsvMapping = {
      delimiter: ",",
      headerRow: 0,
      columns: { date: 0, payee: 1, memo: -1, outflow: -1, inflow: -1, amount: 2, category: -1 },
      chargePositive: true,
    };
    const mapped = parseMappedCsv("date,payee,amount\n2025-06-27,Nubank,10.00\n", mapping, { metadata: true });
    expect(lines(mapped.rows)).toEqual(["2025-06-27,Nubank,10.00"]);
  });

  it("is the line itself for the Itaú TXT and the cells joined by tabs for a sheet", () => {
    const txt = parseItauExtratoTxt("17/03/2025;PIX TRANSF ID_A15/03;-2327,00;extra\r\n", { metadata: true });
    expect(lines(txt.rows)).toEqual(["17/03/2025;PIX TRANSF ID_A15/03;-2327,00;extra"]);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(
      wb,
      XLSX.utils.aoa_to_sheet([
        ["Lançamentos", "", "", "", ""],
        ["data", "lançamento", "ag./origem", "valor (R$)", "saldos (R$)"],
        ["13/10/2026", "PIX TRANSF YURI FR13/10", "", 5200, ""],
      ]),
      "S",
    );
    const extrato = parseItauExtratoXls(new Uint8Array(XLSX.write(wb, { bookType: "xls", type: "array" }) as ArrayBuffer), { metadata: true });
    expect(lines(extrato.rows)).toEqual(["13/10/2026\tPIX TRANSF YURI FR13/10\t\t5200"]);
  });
});
