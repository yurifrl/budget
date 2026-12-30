/**
 * Turning an old `metadata` rule (a jq path into the bank's JSON,
 * `./metadata-match`) into a field rule (`./field-rule`). Only an AND of
 * `path == "text"` whose every path is a field we keep has an exact
 * counterpart; anything else is refused with the reason the user is shown.
 *
 * `needsProof`: the expression reads right, but the JSON it asked about was a
 * guess, so the caller may only convert it when stored rows show both rules
 * hold for the same, non-empty set:
 * - `.counterparty.document == "31987654321"`: the file parser stored any line
 *   of 11 or more digits there, so the value may be a phone number;
 * - `.description | contains("Agência: 0001 / Conta: 123")`: an account read
 *   out of free text.
 */

import type { FieldConditions, RuleField, RuleSource } from './field-rule';
import { readConditions, ruleFields } from './field-rule';
import { parseMatchExpression, type MatchExpr } from './metadata-match';

/** Why a rule was not converted. */
export const conversionReasons = [
  /** Something other than "this field is exactly this text", joined by `and`. */
  'not_a_comparison',
  /** It asks about a field the app does not keep. */
  'field_not_kept',
  /** It asks about both the payer and the receiver; a rule knows the other party only. */
  'both_sides',
  /** No longer given (budget-k3hh), kept for records: it held for rows through our own side of the payment, where the other party was anybody. */
  'own_side',
  /** No longer given either: it held for rows where the app cannot tell which side is ours: account holder not known, or a joint account. */
  'other_party_unknown',
  /** The value is not one that field can have. */
  'value_unreadable',
  /** The bank hid too much of the value. */
  'value_hidden',
  /** Plain digits that may be a phone number, not a document. */
  'maybe_phone',
  /** On the typed columns it would not hold for the same rows. */
  'different_rows',
  /** Another rule of the same payee already says the same. */
  'same_rule_exists',
  /** A rule of another payee already says the same: the two only differ in how the bank wrote the value. */
  'same_rule_other_payee',
  /** As a field rule it, or another rule, would decide a stored row that is decided otherwise now. */
  'changes_winner',
  /** Its reading as fields was a guess, and it held for no stored row that shows it. */
  'not_proven',
] as const;
export type ConversionReason = (typeof conversionReasons)[number];

export type ConvertedCondition =
  | {
      ok: true;
      conditions: FieldConditions;
      /** The reason to give when no stored row proves it. */
      needsProof: ConversionReason | null;
      /** The only kind of row that has the JSON it asks about; null when both have it. */
      source: RuleSource | null;
      /** It is (partly) a field rule spelled as an expression (`fieldRuleExpression`), so it holds for no JSON. */
      spelled: boolean;
    }
  | { ok: false; reason: ConversionReason };

type Target = { field: RuleField; source: RuleSource | null; direction?: 'payer' | 'receiver'; guessed?: boolean };

const OWN_ROOT = 'bank_data';

const PARTY_FIELDS: Record<string, RuleField> = {
  'documentNumber.value': 'document',
  branchNumber: 'branch',
  accountNumber: 'account_number',
  routingNumber: 'bank',
  routingNumberISPB: 'bank',
  name: 'name',
};
const OTHER_FIELDS: Record<string, Target> = {
  'counterparty.document': { field: 'document', source: 'file', guessed: true },
  'counterparty.agency': { field: 'branch', source: 'file' },
  'counterparty.account': { field: 'account_number', source: 'file' },
  'counterparty.name': { field: 'name', source: 'file' },
  category: { field: 'category', source: 'bank' },
  operationType: { field: 'operation_type', source: 'bank' },
  'paymentData.paymentMethod': { field: 'payment_method', source: 'bank' },
  'merchant.cnpj': { field: 'merchant_document', source: 'bank' },
  'merchant.name': { field: 'merchant_name', source: 'bank' },
};

/**
 * How a field rule reads as an expression, for apps from before field rules: they show it, and send it back when they save a
 * weight, copy the rule or undo its removal. No bank sends a `bank_data` object, so the text can mean nothing else, and it
 * converts back to exactly the same rule.
 */
export function fieldRuleExpression(conditions: FieldConditions): string {
  return ruleFields
    .flatMap((field) => (conditions[field] === undefined ? [] : [`.${OWN_ROOT}.${field} == ${JSON.stringify(conditions[field])}`]))
    .join(' and ');
}

function targetOf(expr: MatchExpr): Target | null {
  if (expr.kind !== 'path') return null;
  const [root, name] = expr.steps;
  if (root === OWN_ROOT) {
    const field = ruleFields.find((known) => known === name);
    return field && expr.steps.length === 2 ? { field, source: null } : null;
  }
  const path = expr.steps.join('.');
  const party = /^paymentData\.(payer|receiver)\.(.+)$/.exec(path);
  if (!party) return Object.hasOwn(OTHER_FIELDS, path) ? OTHER_FIELDS[path]! : null;
  const field = Object.hasOwn(PARTY_FIELDS, party[2]!) ? PARTY_FIELDS[party[2]!]! : null;
  return field && { field, source: 'bank', direction: party[1] as 'payer' | 'receiver' };
}

const conjuncts = (expr: MatchExpr): MatchExpr[] => (expr.kind === 'and' ? [...conjuncts(expr.left), ...conjuncts(expr.right)] : [expr]);

/** `Agência: 0001 / Conta: 123` or `Conta: 123`, whole, with nothing a regex could read another way. */
const ACCOUNT_TEXT = /^(?:Ag[êe]ncia:\s*(\d+)\s*\/\s*)?Conta:\s*([\d-]+)$/i;

function accountInText(expr: MatchExpr): { branch?: string; account_number: string } | null {
  if (expr.kind !== 'pipe' || expr.left.kind !== 'path' || expr.left.steps.join('.') !== 'description') return null;
  if (expr.right.kind !== 'call' || (expr.right.name !== 'contains' && expr.right.name !== 'test')) return null;
  const found = ACCOUNT_TEXT.exec(expr.right.args[0]!);
  return found && { ...(found[1] === undefined ? {} : { branch: found[1] }), account_number: found[2]! };
}

export function convertMetadataCondition(condition: string): ConvertedCondition {
  const refuse = (reason: ConversionReason): ConvertedCondition => ({ ok: false, reason });
  const parsed = parseMatchExpression(condition);
  if (!parsed.ok) return refuse('not_a_comparison');
  const raw: FieldConditions = {};
  let needsProof: ConversionReason | null = null;
  const sources = new Set<RuleSource>();
  let spelled = false;
  const put = (field: RuleField, value: string): ConversionReason | null => {
    if (raw[field] !== undefined && raw[field] !== value) return field === 'direction' ? 'both_sides' : 'not_a_comparison';
    raw[field] = value;
    return null;
  };
  for (const part of conjuncts(parsed.expr)) {
    const inText = accountInText(part);
    if (inText) {
      const clash = (inText.branch === undefined ? null : put('branch', inText.branch)) ?? put('account_number', inText.account_number);
      if (clash) return refuse(clash);
      needsProof ??= 'different_rows';
      continue;
    }
    if (part.kind !== 'compare' || part.op !== '==') return refuse('not_a_comparison');
    const [path, literal] = part.left.kind === 'path' ? [part.left, part.right] : [part.right, part.left];
    if (path.kind !== 'path' || literal.kind !== 'literal' || typeof literal.value !== 'string') return refuse('not_a_comparison');
    const target = targetOf(path);
    if (!target) return refuse('field_not_kept');
    if (target.source) sources.add(target.source);
    if (path.steps[0] === OWN_ROOT) spelled = true;
    const clash = (target.direction ? put('direction', target.direction) : null) ?? put(target.field, literal.value);
    if (clash) return refuse(clash);
    // Punctuation is what makes a run of digits a document; without it the parser may have read a phone number.
    if (target.guessed && /^\d+$/.test(literal.value.trim())) needsProof = 'maybe_phone';
  }
  const read = readConditions(raw);
  if (!read.ok) return refuse(read.problem.code === 'hidden' ? 'value_hidden' : 'value_unreadable');
  return { ok: true, conditions: read.conditions, needsProof, source: sources.size === 1 ? [...sources][0]! : null, spelled };
}
