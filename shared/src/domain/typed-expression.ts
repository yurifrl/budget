/**
 * An old renaming expression (`./metadata-match`) asked of the typed columns instead of the bank's JSON (budget-k3hh). It takes over
 * when the JSON is deleted (budget-wsl8), so it must hold for the same rows.
 *
 * `KeptRecord` is what the columns keep of the object a bank or a file sent, under the object's own names, with each side of the
 * payment in the role the bank gave it. So who we are in the payment does not matter: an account whose holder is not known, a joint
 * account, a refund that repeats the parties and our own side are all read as the expression read them.
 *
 * Texts are kept as sent, so any test on them means what it meant. Numbers (document, branch, account, bank) are kept in the one
 * form of `./bank-identity`, and so are the values of a file's other party: there only "is" and "is not" a text can be asked, and the
 * text is brought to the same form. Equal texts have equal forms, hidden positions and the dash of a check digit stay, so the typed
 * expression loses no row, and takes one more only when the same value was sent in another spelling: a document with and without
 * its punctuation, branch `1` and `0001`, account `0123-4` and `123-4`, a bank by its code and by its ISPB.
 *
 * One value the columns do not keep: a plain document that lost its zeros and came without its type (`2345678909`). A rule on it
 * loses such a row; the comparison of the two judgements (api: `budget/domain/rule-shadow.ts`) would show it.
 */
import { normalizeAccountNumber, normalizeBankCode, normalizeBranch, normalizeDocument, normalizeHolderName, normalizeIspb } from './bank-identity';
import { evaluateMatch, parseMatchExpression, type MatchExpr } from './metadata-match';
import type { ConversionReason } from './metadata-rule-conversion';
import { cleanName, punctuatedDocument } from './statement-party';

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
  /** The other party as a statement file named it; null for a bank's row. */
  counterparty: { name: string | null; document: string | null; agency: string | null; account: string | null } | null;
}

/** Kept as sent. */
const TEXTS = new Set([
  'description',
  'category',
  'operationType',
  'paymentData.paymentMethod',
  'paymentData.payer.name',
  'paymentData.receiver.name',
  'merchant.name',
  'merchant.cnpj',
]);

type Forms = readonly (readonly [path: string, value: string | null])[];
type Reader = (sent: string) => Forms;

/** A plain number is read by the type sent next to it, which the expression does not say: each reading it can have. */
const documents = (sent: string): Forms =>
  [...new Set([undefined, 'CPF', 'CNPJ'].map((type) => normalizeDocument(sent, type)?.document ?? null))].filter((value) => value !== null).map((value) => ['documentNumber.value', value]);

const SIDE: Readonly<Record<string, Reader>> = {
  'documentNumber.value': documents,
  branchNumber: (sent) => [['branchNumber', normalizeBranch(sent)]],
  accountNumber: (sent) => [['accountNumber', normalizeAccountNumber(sent)]],
  // Some banks send the 8-digit ISPB where the code belongs; it is kept as the ISPB.
  routingNumber: (sent) => (/^\s*\d{8}\s*$/.test(sent) ? [['routingNumberISPB', normalizeIspb(sent)]] : [['routingNumber', normalizeBankCode(sent)]]),
  routingNumberISPB: (sent) => [['routingNumberISPB', normalizeIspb(sent)]],
};
const COUNTERPARTY: Readonly<Record<string, Reader>> = {
  name: (sent) => [['name', normalizeHolderName(cleanName(sent))]],
  document: (sent) => [['document', normalizeDocument(punctuatedDocument(sent) ?? sent)?.document ?? null]],
  agency: (sent) => [['agency', normalizeBranch(sent)]],
  account: (sent) => [['account', normalizeAccountNumber(sent)]],
};

/** How a text compared with this path is kept; null when the path is not one of the numbers. */
function readerOf(path: string): Reader | null {
  const [, root, name] = /^(paymentData\.payer|paymentData\.receiver|counterparty)\.(.+)$/.exec(path) ?? [];
  const readers = root === 'counterparty' ? COUNTERPARTY : SIDE;
  const read = root && Object.hasOwn(readers, name!) ? readers[name!]! : null;
  return read && ((sent) => read(sent).map(([key, value]) => [`${root}.${key}`, value]));
}

class NotKept extends Error {
  constructor(readonly reason: ConversionReason) {
    super(reason);
  }
}

const pathOf = (expr: MatchExpr): string | null => (expr.kind === 'path' ? expr.steps.join('.') : null);
const is = (path: string, value: string): MatchExpr => ({ kind: 'compare', op: '==', left: { kind: 'path', steps: path.split('.') }, right: { kind: 'literal', value } });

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
    case 'path': {
      const path = pathOf(expr)!;
      // No bank sends `bank_data`: it held for no JSON (`fieldRuleExpression`).
      if (TEXTS.has(path) || expr.steps[0] === 'bank_data') return expr;
      throw new NotKept(readerOf(path) ? 'not_a_comparison' : 'field_not_kept');
    }
    case 'pipe':
      return { ...expr, left: typed(expr.left), right: onValue(expr.right) };
    case 'and':
    case 'or':
      return { ...expr, left: typed(expr.left), right: typed(expr.right) };
    case 'call':
      // On the object itself.
      throw new NotKept('not_a_comparison');
    case 'compare': {
      const [path, other] = expr.left.kind === 'path' ? [expr.left, expr.right] : [expr.right, expr.left];
      const text = other.kind === 'literal' && typeof other.value === 'string' ? other.value : null;
      const read = path.kind === 'path' ? readerOf(pathOf(path)!) : null;
      // A blank text is kept as none.
      if (path.kind === 'path' && text?.trim() === '') throw new NotKept('value_unreadable');
      if (!read) return { ...expr, left: typed(expr.left), right: typed(expr.right) };
      if (text === null || (expr.op !== '==' && expr.op !== '!=')) throw new NotKept('not_a_comparison');
      const forms = read(text).flatMap(([key, value]) => (value === null ? [] : [is(key, value)]));
      if (forms.length === 0) throw new NotKept('value_unreadable');
      const any = forms.reduce((left, right) => ({ kind: 'or', left, right }));
      return expr.op === '==' ? any : { kind: 'pipe', left: any, right: { kind: 'call', name: 'not', args: [] } };
    }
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
