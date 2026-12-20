import { describe, it, expect } from "bun:test";
import { evaluateMatch, parseMatchExpression, type MatchExpr } from "./metadata-match";

function parse(src: string): MatchExpr {
  const r = parseMatchExpression(src);
  if (!r.ok) throw new Error(`parse failed at ${r.at}: ${r.error}`);
  return r.expr;
}

const matches = (src: string, data: unknown): boolean => evaluateMatch(parse(src), data);

function parseError(src: string): { error: string; at: number } {
  const r = parseMatchExpression(src);
  if (r.ok) throw new Error(`expected a parse error for ${src}`);
  return { error: r.error, at: r.at };
}

const pluggyRow = {
  description: "Pix recebido YURI FREIRE LIMA LTDA",
  paymentData: {
    payer: {
      name: "YURI FREIRE LIMA LTDA",
      branchNumber: null,
      accountNumber: null,
      routingNumber: "301",
      documentNumber: { type: "CNPJ", value: "54.066.665/0001-27" },
    },
    receiver: { documentNumber: { type: "CPF", value: "397.004.978-44" } },
    paymentMethod: "PIX",
  },
};

const csvRow = {
  description: "Pix enviado - YURI FREIRE LIMA\n397.***.***-44\nAgência: 9395 / Conta: 00109466",
};

describe("real rules", () => {
  const cnpjRule =
    '.paymentData.payer.documentNumber.value == "54.066.665/0001-27" or .paymentData.receiver.documentNumber.value == "54.066.665/0001-27"';

  it("Pluggy: matches the payer document", () => {
    expect(matches(cnpjRule, pluggyRow)).toBe(true);
  });

  it("Pluggy: a row without paymentData is false, not an error", () => {
    expect(matches(cnpjRule, { description: "Pix recebido YURI FREIRE LIMA LTDA" })).toBe(false);
  });

  it("CSV: test() on the description", () => {
    expect(matches('.description | test("Conta: 00109466")', csvRow)).toBe(true);
    expect(matches('.description | test("Agência: 0001 / Conta: 57930417")', csvRow)).toBe(false);
  });

  it("CSV: ascii_downcase | contains", () => {
    expect(matches('.description | ascii_downcase | contains("yuri freire")', csvRow)).toBe(true);
  });
});

describe("paths", () => {
  const data = { a: { b: { c: 1 } }, "x y": "sp", list: [10, 20, 30], s: "str" };

  it("identity and nested fields", () => {
    expect(matches(". == null", null)).toBe(true);
    expect(matches(".a.b.c == 1", data)).toBe(true);
    expect(matches('.["x y"] == "sp"', data)).toBe(true);
    expect(matches('."x y" == "sp"', data)).toBe(true);
    expect(matches('.a["b"].c == 1', data)).toBe(true);
  });

  it("array indexes, including negative and .[n]", () => {
    expect(matches(".list[0] == 10", data)).toBe(true);
    expect(matches(".list[-1] == 30", data)).toBe(true);
    expect(matches(".list.[1] == 20", data)).toBe(true);
    expect(matches(".list[9] == null", data)).toBe(true);
  });

  it("missing or mistyped paths are null, never throw", () => {
    expect(matches(".nope.deeper == null", data)).toBe(true);
    expect(matches(".s.x == null", data)).toBe(true);
    expect(matches(".s[0] == null", data)).toBe(true);
    expect(matches(".list.x == null", data)).toBe(true);
    expect(matches(".a", undefined)).toBe(false);
  });

  it("does not reach the prototype", () => {
    expect(matches(".constructor == null", {})).toBe(true);
    expect(matches('.["__proto__"] == null', {})).toBe(true);
  });
});

describe("truthiness and logic", () => {
  it("false and null are falsy, everything else truthy", () => {
    expect(matches(".", false)).toBe(false);
    expect(matches(".", null)).toBe(false);
    expect(matches(".", 0)).toBe(true);
    expect(matches(".", "")).toBe(true);
    expect(matches(".", [])).toBe(true);
  });

  it("and / or / not", () => {
    expect(matches("true and false", null)).toBe(false);
    expect(matches("false or true", null)).toBe(true);
    expect(matches(".a | not", { a: null })).toBe(true);
    expect(matches(".a == 1 | not", { a: 1 })).toBe(false);
    expect(matches("not(.a == 1)", { a: 2 })).toBe(true);
    expect(matches(".a == 1 or .b == 2 | not", { a: 1 })).toBe(false);
  });

  it("and binds tighter than or; parentheses override", () => {
    expect(matches("true or false and false", null)).toBe(true);
    expect(matches("(true or false) and false", null)).toBe(false);
  });
});

describe("comparisons", () => {
  it("numbers, strings and jq cross-type order", () => {
    expect(matches(".n > 5", { n: 10 })).toBe(true);
    expect(matches(".n <= -1.5", { n: -2 })).toBe(true);
    expect(matches('.s < "b"', { s: "a" })).toBe(true);
    expect(matches(".x < 0", { x: null })).toBe(true);
    expect(matches('1 < "1"', null)).toBe(true);
    expect(matches(".n != 1", { n: 1 })).toBe(false);
  });

  it("deep equality for arrays and objects", () => {
    expect(matches(".a == .b", { a: { x: [1, 2] }, b: { x: [1, 2] } })).toBe(true);
    expect(matches(".a == .b", { a: [1], b: [1, 2] })).toBe(false);
  });
});

describe("functions", () => {
  it("test with flags", () => {
    expect(matches('.d | test("^pix"; "i")', { d: "PIX enviado" })).toBe(true);
    expect(matches('.d | test("^pix")', { d: "PIX enviado" })).toBe(false);
  });

  it("startswith / endswith / length", () => {
    expect(matches('.d | startswith("Pix")', { d: "Pix x" })).toBe(true);
    expect(matches('.d | endswith("x")', { d: "Pix x" })).toBe(true);
    expect(matches(".d | length == 3", { d: "açú" })).toBe(true);
    expect(matches(".l | length == 2", { l: [1, 2] })).toBe(true);
    expect(matches(".missing | length == 0", {})).toBe(true);
  });

  it("type mismatches are false, not errors", () => {
    expect(matches('.n | test("1")', { n: 1 })).toBe(false);
    expect(matches('.n | contains("1")', { n: [1] })).toBe(false);
    expect(matches(".n | ascii_downcase", { n: 1 })).toBe(false);
  });
});

describe("parse errors", () => {
  it("dangling comparison", () => {
    expect(parseError(".a ==")).toEqual({
      error: "expected an expression after '==', found end of input",
      at: 5,
    });
  });

  it("unknown function names the token", () => {
    expect(parseError("foo(1)")).toEqual({ error: "unknown function 'foo'", at: 0 });
  });

  it("unterminated string points at its start", () => {
    expect(parseError('.a == "abc')).toEqual({ error: "unterminated string", at: 6 });
  });

  it("other rejections", () => {
    expect(parseError("").error).toBe("expression is empty");
    expect(parseError("..").error).toBe("unexpected '.'");
    expect(parseError(".a[]").at).toBe(3);
    expect(parseError(".a == 1 == 2").error).toContain("chained");
    expect(parseError('test(.a)').error).toContain("string literals");
    expect(parseError("length(1)").error).toBe("'length' takes no arguments");
    expect(parseError("test").error).toContain("takes 1 or 2");
    expect(parseError('test("a"; "g")').error).toContain("unsupported regex flags");
    expect(parseError('test("(")').error).toContain("invalid regex");
    expect(parseError('test("(a+)+$")').error).toContain("nested quantifier");
    expect(parseError('test("(a)\\\\1")').error).toContain("backreferences");
    expect(parseError(`test("${"a".repeat(201)}")`).error).toContain("200");
    expect(parseError('"\\(x)"').error).toContain("interpolation");
    expect(parseError(".a + 1")).toEqual({ error: "unexpected character '+'", at: 3 });
    expect(parseError("(.a").error).toContain("expected ')'");
  });

  it("length and nesting caps", () => {
    expect(parseError(`.a == "${"x".repeat(600)}"`).error).toContain("500");
    expect(parseError(`${"(".repeat(40)}.a${")".repeat(40)}`).error).toBe("expression is nested too deeply");
  });
});
