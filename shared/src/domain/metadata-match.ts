/**
 * A small, dependency-free jq subset for testing a transaction's metadata
 * (a Pluggy raw transaction, or a parsed CSV row object) in payee rules.
 *
 * Supported (jq semantics unless noted):
 * - paths: `.`, `.a.b`, `.a["x y"]`, `."x y"`, `.a[0]`, `.a[-1]`, `.a.[0]`
 * - literals: strings (JSON escapes), numbers, `true`, `false`, `null`
 * - `==`, `!=`, `<`, `<=`, `>`, `>=` (jq ordering across types; not chainable)
 * - `and`, `or`, `not` (postfix `x | not`, and prefix `not(x)` as a shorthand)
 * - parentheses, pipe `|` (the right side runs against the left value)
 * - `test("re")`, `test("re"; "i")`, `contains("s")`, `startswith("s")`,
 *   `endswith("s")`, `ascii_downcase`, `length`
 *
 * Deliberate differences from jq, for rules that must never blow up:
 * - Evaluation never throws. A missing path is `null`; a type error (indexing a
 *   string, `test` on a number, ...) yields `null`/`false` instead of aborting,
 *   so `.paymentData.payer.name | test("x")` is simply false when absent.
 * - Function arguments must be string literals, so every regex is validated
 *   and compiled when the rule is saved.
 * - `contains` works on strings only (for anything else it is false).
 *
 * Safety: expressions are capped at {@link MAX_EXPRESSION_LENGTH} characters
 * and {@link MAX_NESTING} levels of nesting; there are no loops, recursion
 * (`..`) or generators. Regex has no timeout in JS, so patterns are capped at
 * {@link MAX_REGEX_LENGTH} characters, and backreferences and nested
 * quantifiers such as `(a+)+` (the usual catastrophic-backtracking shapes)
 * are rejected. Compiled patterns are cached.
 */

export const MAX_EXPRESSION_LENGTH = 500;
export const MAX_REGEX_LENGTH = 200;
export const MAX_NESTING = 32;

export type PathStep = string | number;
export type CompareOp = "==" | "!=" | "<" | "<=" | ">" | ">=";
export type MatchFunction =
  | "test"
  | "contains"
  | "startswith"
  | "endswith"
  | "ascii_downcase"
  | "length"
  | "not";

export type MatchExpr =
  | { kind: "path"; steps: PathStep[] }
  | { kind: "literal"; value: string | number | boolean | null }
  | { kind: "pipe"; left: MatchExpr; right: MatchExpr }
  | { kind: "and" | "or"; left: MatchExpr; right: MatchExpr }
  | { kind: "compare"; op: CompareOp; left: MatchExpr; right: MatchExpr }
  | { kind: "call"; name: MatchFunction; args: string[] };

export type ParseResult = { ok: true; expr: MatchExpr } | { ok: false; error: string; at: number };

// ---------------------------------------------------------------- lexer

type Token =
  | { t: "dot"; at: number }
  | { t: "field"; name: string; at: number }
  | { t: "ident"; name: string; at: number }
  | { t: "string"; value: string; at: number }
  | { t: "number"; value: number; at: number }
  | { t: "op"; op: CompareOp; at: number }
  | { t: "punct"; p: "(" | ")" | "[" | "]" | "|" | ";"; at: number }
  | { t: "eof"; at: number };

class MatchSyntaxError extends Error {
  constructor(
    message: string,
    readonly at: number,
  ) {
    super(message);
  }
}

const IDENT_START = /[A-Za-z_]/;
const IDENT_PART = /[A-Za-z0-9_]/;
const DIGIT = /[0-9]/;
const ESCAPES: Record<string, string> = { '"': '"', "\\": "\\", "/": "/", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };

function readString(src: string, start: number): { value: string; end: number } {
  let i = start + 1;
  let out = "";
  while (i < src.length) {
    const c = src[i]!;
    if (c === '"') return { value: out, end: i + 1 };
    if (c === "\\") {
      const e = src[i + 1];
      if (e === undefined) break;
      if (e === "(") throw new MatchSyntaxError("string interpolation \\( is not supported", i);
      if (e === "u") {
        const hex = src.slice(i + 2, i + 6);
        if (!/^[0-9A-Fa-f]{4}$/.test(hex)) throw new MatchSyntaxError("invalid \\u escape in string", i);
        out += String.fromCharCode(parseInt(hex, 16));
        i += 6;
        continue;
      }
      const mapped = ESCAPES[e];
      if (mapped === undefined) throw new MatchSyntaxError(`invalid escape \\${e} in string`, i);
      out += mapped;
      i += 2;
      continue;
    }
    out += c;
    i++;
  }
  throw new MatchSyntaxError("unterminated string", start);
}

function lex(src: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    const at = i;
    if (c === ".") {
      const n = src[i + 1];
      if (n !== undefined && IDENT_START.test(n)) {
        let j = i + 2;
        while (j < src.length && IDENT_PART.test(src[j]!)) j++;
        tokens.push({ t: "field", name: src.slice(i + 1, j), at });
        i = j;
      } else if (n === '"') {
        const s = readString(src, i + 1);
        tokens.push({ t: "field", name: s.value, at });
        i = s.end;
      } else {
        tokens.push({ t: "dot", at });
        i++;
      }
      continue;
    }
    if (c === '"') {
      const s = readString(src, i);
      tokens.push({ t: "string", value: s.value, at });
      i = s.end;
      continue;
    }
    if (DIGIT.test(c) || (c === "-" && DIGIT.test(src[i + 1] ?? ""))) {
      const m = /^-?[0-9]+(\.[0-9]+)?([eE][+-]?[0-9]+)?/.exec(src.slice(i))!;
      tokens.push({ t: "number", value: Number(m[0]), at });
      i += m[0].length;
      continue;
    }
    if (IDENT_START.test(c)) {
      let j = i + 1;
      while (j < src.length && IDENT_PART.test(src[j]!)) j++;
      tokens.push({ t: "ident", name: src.slice(i, j), at });
      i = j;
      continue;
    }
    const two = src.slice(i, i + 2);
    if (two === "==" || two === "!=" || two === "<=" || two === ">=") {
      tokens.push({ t: "op", op: two, at });
      i += 2;
      continue;
    }
    if (c === "<" || c === ">") {
      tokens.push({ t: "op", op: c, at });
      i++;
      continue;
    }
    if (c === "(" || c === ")" || c === "[" || c === "]" || c === "|" || c === ";") {
      tokens.push({ t: "punct", p: c, at });
      i++;
      continue;
    }
    throw new MatchSyntaxError(`unexpected character '${c}'`, at);
  }
  tokens.push({ t: "eof", at: src.length });
  return tokens;
}

// ---------------------------------------------------------------- parser

const FUNCTIONS: Record<Exclude<MatchFunction, "not">, { min: number; max: number }> = {
  test: { min: 1, max: 2 },
  contains: { min: 1, max: 1 },
  startswith: { min: 1, max: 1 },
  endswith: { min: 1, max: 1 },
  ascii_downcase: { min: 0, max: 0 },
  length: { min: 0, max: 0 },
};

function describe(tok: Token): string {
  switch (tok.t) {
    case "eof":
      return "end of input";
    case "dot":
      return "'.'";
    case "field":
      return `'.${tok.name}'`;
    case "ident":
      return `'${tok.name}'`;
    case "string":
      return `string ${JSON.stringify(tok.value)}`;
    case "number":
      return `number ${tok.value}`;
    case "op":
      return `'${tok.op}'`;
    case "punct":
      return `'${tok.p}'`;
  }
}

class Parser {
  private pos = 0;
  private depth = 0;

  constructor(private readonly tokens: Token[]) {}

  private peek(): Token {
    return this.tokens[this.pos]!;
  }

  private next(): Token {
    const tok = this.tokens[this.pos]!;
    if (tok.t !== "eof") this.pos++;
    return tok;
  }

  private isPunctAt(pos: number, p: string): boolean {
    const tok = this.tokens[pos];
    return tok?.t === "punct" && tok.p === p;
  }

  private isPunct(p: string): boolean {
    return this.isPunctAt(this.pos, p);
  }

  private isKeyword(name: string): boolean {
    const tok = this.peek();
    return tok.t === "ident" && tok.name === name;
  }

  private expectPunct(p: string, context: string): void {
    const tok = this.next();
    if (tok.t !== "punct" || tok.p !== p) {
      throw new MatchSyntaxError(`expected '${p}' ${context}, found ${describe(tok)}`, tok.at);
    }
  }

  private nest<T>(at: number, fn: () => T): T {
    if (++this.depth > MAX_NESTING) throw new MatchSyntaxError("expression is nested too deeply", at);
    try {
      return fn();
    } finally {
      this.depth--;
    }
  }

  parseAll(): MatchExpr {
    const expr = this.parsePipe();
    const tok = this.peek();
    if (tok.t !== "eof") throw new MatchSyntaxError(`unexpected ${describe(tok)}`, tok.at);
    return expr;
  }

  private parsePipe(): MatchExpr {
    let left = this.parseOr();
    while (this.isPunct("|")) {
      this.next();
      const right = this.parseOr();
      left = { kind: "pipe", left, right };
    }
    return left;
  }

  private parseOr(): MatchExpr {
    let left = this.parseAnd();
    while (this.isKeyword("or")) {
      this.next();
      left = { kind: "or", left, right: this.parseAnd() };
    }
    return left;
  }

  private parseAnd(): MatchExpr {
    let left = this.parseCompare();
    while (this.isKeyword("and")) {
      this.next();
      left = { kind: "and", left, right: this.parseCompare() };
    }
    return left;
  }

  private parseCompare(): MatchExpr {
    const left = this.parseTerm();
    const tok = this.peek();
    if (tok.t !== "op") return left;
    this.next();
    const right = this.parseTerm(tok);
    const after = this.peek();
    if (after.t === "op") throw new MatchSyntaxError("comparisons cannot be chained; use 'and'", after.at);
    return { kind: "compare", op: tok.op, left, right };
  }

  private parseTerm(after?: Token): MatchExpr {
    const tok = this.peek();
    switch (tok.t) {
      case "dot":
      case "field":
        return this.parsePath();
      case "string":
        this.next();
        return { kind: "literal", value: tok.value };
      case "number":
        this.next();
        return { kind: "literal", value: tok.value };
      case "punct":
        if (tok.p === "(") {
          this.next();
          const inner = this.nest(tok.at, () => this.parsePipe());
          this.expectPunct(")", "to close '('");
          return inner;
        }
        break;
      case "ident":
        return this.parseIdent(tok);
      default:
        break;
    }
    const context = after ? ` after ${describe(after)}` : "";
    throw new MatchSyntaxError(`expected an expression${context}, found ${describe(tok)}`, tok.at);
  }

  private parseIdent(tok: Extract<Token, { t: "ident" }>): MatchExpr {
    this.next();
    switch (tok.name) {
      case "true":
        return { kind: "literal", value: true };
      case "false":
        return { kind: "literal", value: false };
      case "null":
        return { kind: "literal", value: null };
      case "not":
        if (this.isPunct("(")) {
          const open = this.next();
          const inner = this.nest(open.at, () => this.parsePipe());
          this.expectPunct(")", "to close 'not('");
          return { kind: "pipe", left: inner, right: { kind: "call", name: "not", args: [] } };
        }
        return { kind: "call", name: "not", args: [] };
      case "and":
      case "or":
        throw new MatchSyntaxError(`expected an expression, found '${tok.name}'`, tok.at);
    }
    if (!Object.hasOwn(FUNCTIONS, tok.name)) {
      throw new MatchSyntaxError(`unknown function '${tok.name}'`, tok.at);
    }
    const name = tok.name as keyof typeof FUNCTIONS;
    const arity = FUNCTIONS[name];
    const args: string[] = [];
    if (this.isPunct("(")) {
      if (arity.max === 0) throw new MatchSyntaxError(`'${name}' takes no arguments`, this.peek().at);
      this.next();
      for (;;) {
        const arg = this.next();
        if (arg.t !== "string") {
          throw new MatchSyntaxError(`'${name}' arguments must be string literals, found ${describe(arg)}`, arg.at);
        }
        args.push(arg.value);
        if (this.isPunct(";")) {
          this.next();
          continue;
        }
        this.expectPunct(")", `to close '${name}('`);
        break;
      }
    }
    if (args.length < arity.min || args.length > arity.max) {
      const want = arity.min === arity.max ? `${arity.min}` : `${arity.min} or ${arity.max}`;
      throw new MatchSyntaxError(`'${name}' takes ${want} argument(s), got ${args.length}`, tok.at);
    }
    if (name === "test") {
      const error = regexError(args[0]!, args[1] ?? "");
      if (error) throw new MatchSyntaxError(`${error} in test()`, tok.at);
    }
    return { kind: "call", name, args };
  }

  private parsePath(): MatchExpr {
    const steps: PathStep[] = [];
    const first = this.next();
    if (first.t === "field") steps.push(first.name);
    for (;;) {
      const tok = this.peek();
      if (tok.t === "field") {
        this.next();
        steps.push(tok.name);
      } else if (tok.t === "punct" && tok.p === "[") {
        steps.push(this.parseBracket());
      } else if (tok.t === "dot" && steps.length > 0 && this.isPunctAt(this.pos + 1, "[")) {
        this.next(); // `.a.[0]` is the same as `.a[0]`
        steps.push(this.parseBracket());
      } else {
        break;
      }
    }
    return { kind: "path", steps };
  }

  private parseBracket(): PathStep {
    this.next(); // [
    const tok = this.next();
    let step: PathStep;
    if (tok.t === "string") step = tok.value;
    else if (tok.t === "number" && Number.isInteger(tok.value)) step = tok.value;
    else throw new MatchSyntaxError(`expected a string or integer index inside '[ ]', found ${describe(tok)}`, tok.at);
    this.expectPunct("]", "to close '['");
    return step;
  }
}

/** One line for a parse error, with its 1-based character position: what the API and the rule editor show. */
export function describeMatchError(failure: { error: string; at: number }): string {
  return `${failure.error} (at character ${failure.at + 1})`;
}

export function parseMatchExpression(src: string): ParseResult {
  if (src.length > MAX_EXPRESSION_LENGTH) {
    return {
      ok: false,
      error: `expression is longer than ${MAX_EXPRESSION_LENGTH} characters`,
      at: MAX_EXPRESSION_LENGTH,
    };
  }
  try {
    const tokens = lex(src);
    if (tokens.length === 1) return { ok: false, error: "expression is empty", at: 0 };
    return { ok: true, expr: new Parser(tokens).parseAll() };
  } catch (e) {
    if (e instanceof MatchSyntaxError) return { ok: false, error: e.message, at: e.at };
    return { ok: false, error: "invalid expression", at: 0 };
  }
}

// ---------------------------------------------------------------- regex

const REGEX_CACHE_LIMIT = 256;
const regexCache = new Map<string, RegExp>();
// A group holding a quantifier, itself quantified: (a+)+, (\w*)*, (x+){2,}.
const NESTED_QUANTIFIER = /\((?:[^()\\]|\\.)*[+*}](?:[^()\\]|\\.)*\)(?:[+*]|\{\d+,)/;
const BACKREFERENCE = /\\(?:[1-9]|k<)/;

function regexError(pattern: string, flags: string): string | null {
  if (pattern.length > MAX_REGEX_LENGTH) return `regex is longer than ${MAX_REGEX_LENGTH} characters`;
  if (!/^i?$/.test(flags)) return `unsupported regex flags "${flags}" (only "i")`;
  if (BACKREFERENCE.test(pattern)) return "regex backreferences are not allowed";
  if (NESTED_QUANTIFIER.test(pattern)) return "regex has a nested quantifier like (a+)+, which can hang";
  try {
    compileRegex(pattern, flags);
  } catch (e) {
    return `invalid regex: ${e instanceof Error ? e.message : String(e)}`;
  }
  return null;
}

function compileRegex(pattern: string, flags: string): RegExp {
  const key = `${flags}/${pattern}`;
  let re = regexCache.get(key);
  if (!re) {
    re = new RegExp(pattern, flags.includes("i") ? "iu" : "u");
    if (regexCache.size >= REGEX_CACHE_LIMIT) regexCache.clear();
    regexCache.set(key, re);
  }
  return re;
}

// ---------------------------------------------------------------- evaluator

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };

function normalize(v: unknown): Json {
  if (v === null || v === undefined) return null;
  switch (typeof v) {
    case "boolean":
    case "string":
      return v;
    case "number":
      return Number.isFinite(v) ? v : null;
    case "object":
      return v as Json;
    default:
      return null;
  }
}

function truthy(v: Json): boolean {
  return v !== null && v !== false;
}

function typeRank(v: Json): number {
  if (v === null) return 0;
  if (v === false) return 1;
  if (v === true) return 2;
  if (typeof v === "number") return 3;
  if (typeof v === "string") return 4;
  if (Array.isArray(v)) return 5;
  return 6;
}

/** jq's total order: null < false < true < numbers < strings < arrays < objects. */
function compareJson(a: Json, b: Json): number {
  const ra = typeRank(a);
  const rb = typeRank(b);
  if (ra !== rb) return ra - rb;
  if (typeof a === "number" && typeof b === "number") return a === b ? 0 : a < b ? -1 : 1;
  if (typeof a === "string" && typeof b === "string") return a === b ? 0 : a < b ? -1 : 1;
  if (Array.isArray(a) && Array.isArray(b)) {
    for (let i = 0; i < Math.min(a.length, b.length); i++) {
      const c = compareJson(normalize(a[i]), normalize(b[i]));
      if (c !== 0) return c;
    }
    return a.length - b.length;
  }
  if (ra === 6) {
    const oa = a as Record<string, Json>;
    const ob = b as Record<string, Json>;
    const ka = Object.keys(oa).sort();
    const kb = Object.keys(ob).sort();
    const keys = compareJson(ka, kb);
    if (keys !== 0) return keys;
    for (const k of ka) {
      const c = compareJson(normalize(oa[k]), normalize(ob[k]));
      if (c !== 0) return c;
    }
  }
  return 0;
}

function step(v: Json, s: PathStep): Json {
  if (v === null) return null;
  if (typeof s === "string") {
    if (typeof v !== "object" || Array.isArray(v)) return null;
    return Object.hasOwn(v, s) ? normalize(v[s]) : null;
  }
  if (!Array.isArray(v)) return null;
  const i = s < 0 ? v.length + s : s;
  return i >= 0 && i < v.length ? normalize(v[i]) : null;
}

function callFunction(name: MatchFunction, args: string[], v: Json): Json {
  switch (name) {
    case "not":
      return !truthy(v);
    case "length":
      if (v === null) return 0;
      if (typeof v === "string") return [...v].length;
      if (typeof v === "number") return Math.abs(v);
      if (Array.isArray(v)) return v.length;
      if (typeof v === "object") return Object.keys(v).length;
      return null;
    case "ascii_downcase":
      return typeof v === "string" ? v.replace(/[A-Z]/g, (c) => c.toLowerCase()) : null;
    case "test":
      return typeof v === "string" && compileRegex(args[0]!, args[1] ?? "").test(v);
    case "contains":
      return typeof v === "string" && v.includes(args[0]!);
    case "startswith":
      return typeof v === "string" && v.startsWith(args[0]!);
    case "endswith":
      return typeof v === "string" && v.endsWith(args[0]!);
  }
}

function evaluate(expr: MatchExpr, input: Json): Json {
  switch (expr.kind) {
    case "literal":
      return expr.value;
    case "path":
      return expr.steps.reduce<Json>(step, input);
    case "pipe":
      return evaluate(expr.right, evaluate(expr.left, input));
    case "and":
      return truthy(evaluate(expr.left, input)) && truthy(evaluate(expr.right, input));
    case "or":
      return truthy(evaluate(expr.left, input)) || truthy(evaluate(expr.right, input));
    case "compare": {
      const c = compareJson(evaluate(expr.left, input), evaluate(expr.right, input));
      switch (expr.op) {
        case "==":
          return c === 0;
        case "!=":
          return c !== 0;
        case "<":
          return c < 0;
        case "<=":
          return c <= 0;
        case ">":
          return c > 0;
        case ">=":
          return c >= 0;
      }
      return false;
    }
    case "call":
      return callFunction(expr.name, expr.args, input);
  }
}

/** True when `expr` yields a truthy value (anything but false/null) for `data`. Never throws. */
export function evaluateMatch(expr: MatchExpr, data: unknown): boolean {
  try {
    return truthy(evaluate(expr, normalize(data)));
  } catch {
    return false;
  }
}
