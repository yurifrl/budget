/**
 * An old renaming expression (`./metadata-match`) asked of the typed columns instead of the bank's JSON (budget-k3hh). It takes over
 * when the JSON is deleted (budget-wsl8), so it must hold for the same rows.
 *
 * `KeptRecord` is what the columns keep of the object a bank or a file sent, under the object's own names and exactly as sent, with
 * each side of the payment in the role the bank gave it. So the spelling of a value means what it meant, and who we are in the payment
 * does not matter: an account whose holder is not known, a joint account, a refund that repeats the parties and our own side are all
 * read as the expression read them. The normalized columns next to these (`./bank-identity`) are for rules written as fields.
 *
 * Not told apart from a value that was not sent: a blank text, and a number or a flag where a text belongs.
 */
import { evaluateMatch, parseMatchExpression, type MatchExpr } from './metadata-match';
import type { ConversionReason } from './metadata-rule-conversion';

/** One side of `paymentData`. */
export interface KeptSide {
  name: string | null;
  documentNumber: { value: string | null };
  branchNumber: string | null;
  accountNumber: string | null;
  routingNumber: string | null;
  routingNumberISPB: string | null;
}

export interface KeptRecord {
  description: string | null;
  category: string | null;
  operationType: string | null;
  paymentData: { paymentMethod: string | null; payer: KeptSide | null; receiver: KeptSide | null };
  merchant: { name: string | null; cnpj: string | null };
  /** The other party as the parser of a statement file wrote it; null for a bank's row. */
  counterparty: { name: string | null; document: string | null; agency: string | null; account: string | null } | null;
}

const SIDE = ['name', 'documentNumber.value', 'branchNumber', 'accountNumber', 'routingNumber', 'routingNumberISPB'];
/** Where an expression may look: each a text, kept as sent. */
const KEPT = new Set([
  'description',
  'category',
  'operationType',
  'paymentData.paymentMethod',
  ...['payer', 'receiver'].flatMap((role) => SIDE.map((key) => `paymentData.${role}.${key}`)),
  'merchant.name',
  'merchant.cnpj',
  ...['name', 'document', 'agency', 'account'].map((key) => `counterparty.${key}`),
]);

class NotKept extends Error {
  constructor(readonly reason: ConversionReason) {
    super(reason);
  }
}

/** What follows a `|`: it may only look at the value it is given. */
function onValue(expr: MatchExpr): MatchExpr {
  if (expr.kind === 'path' && expr.steps.length > 0) throw new NotKept('field_not_kept');
  if ('left' in expr) [expr.left, expr.right].forEach(onValue);
  return expr;
}

function typed(expr: MatchExpr): MatchExpr {
  switch (expr.kind) {
    case 'literal':
      return expr;
    case 'path':
      // No bank sends `bank_data`: it held for no JSON (`fieldRuleExpression`).
      if (KEPT.has(expr.steps.join('.')) || expr.steps[0] === 'bank_data') return expr;
      throw new NotKept('field_not_kept');
    case 'pipe':
      return { ...expr, left: typed(expr.left), right: onValue(expr.right) };
    case 'and':
    case 'or':
      return { ...expr, left: typed(expr.left), right: typed(expr.right) };
    case 'call':
      // On the object itself.
      throw new NotKept('not_a_comparison');
    case 'compare':
      // A path compared with what is kept as none: a blank text, a number or a flag.
      for (const [path, other] of [[expr.left, expr.right], [expr.right, expr.left]] as const) {
        if (path.kind !== 'path' || other.kind !== 'literal') continue;
        if (typeof other.value === 'string' && other.value.trim() === '') throw new NotKept('value_unreadable');
        if (typeof other.value === 'number' || typeof other.value === 'boolean') throw new NotKept('not_a_comparison');
      }
      return { ...expr, left: typed(expr.left), right: typed(expr.right) };
  }
}

/** The expression over a `KeptRecord`, or why the columns cannot answer it. */
export function typedExpression(condition: string): { ok: true; expr: MatchExpr } | { ok: false; reason: ConversionReason } {
  const parsed = parseMatchExpression(condition);
  if (!parsed.ok) return { ok: false, reason: 'not_a_comparison' };
  try {
    return { ok: true, expr: typed(parsed.expr) };
  } catch (err) {
    if (err instanceof NotKept) return { ok: false, reason: err.reason };
    throw err;
  }
}

export const typedExpressionHolds = (expr: MatchExpr, kept: KeptRecord | null): boolean => kept !== null && evaluateMatch(expr, kept);
