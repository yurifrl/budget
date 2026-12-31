/**
 * Field rules (`./field-rule`) for apps from before them. Such an app knows a rule on the bank data as a `metadata` rule, whose
 * condition is a text like `.paymentData.payer.documentNumber.value == "..."`. It is shown field rules in that form, and sends
 * the text back when it saves a weight, copies a rule or undoes its removal. Only the text is read: nothing is evaluated.
 */
import { readConditions, ruleFields, type FieldConditions, type RuleField } from './field-rule';

const OWN_ROOT = 'bank_data';

/**
 * How a field rule reads as an expression. No bank sends a `bank_data` object, so the text can mean nothing else, and it
 * converts back to exactly the same rule.
 */
export function fieldRuleExpression(conditions: FieldConditions): string {
  return ruleFields
    .flatMap((field) => (conditions[field] === undefined ? [] : [`.${OWN_ROOT}.${field} == ${JSON.stringify(conditions[field])}`]))
    .join(' and ');
}

type Target = { field: RuleField; direction?: 'payer' | 'receiver' };

const PARTY_FIELDS: Record<string, RuleField> = {
  'documentNumber.value': 'document',
  branchNumber: 'branch',
  accountNumber: 'account_number',
  routingNumber: 'bank',
  routingNumberISPB: 'bank',
  name: 'name',
};
/** The other party of a statement file, whose parser stored any long number as the document: plain digits may be a phone number. */
const FILE_DOCUMENT = 'counterparty.document';
const TARGETS: ReadonlyMap<string, Target> = new Map<string, Target>([
  ...ruleFields.map((field): [string, Target] => [`${OWN_ROOT}.${field}`, { field }]),
  ...(['payer', 'receiver'] as const).flatMap((direction) =>
    Object.entries(PARTY_FIELDS).map(([key, field]): [string, Target] => [`paymentData.${direction}.${key}`, { field, direction }]),
  ),
  [FILE_DOCUMENT, { field: 'document' }],
  ['counterparty.agency', { field: 'branch' }],
  ['counterparty.account', { field: 'account_number' }],
  ['counterparty.name', { field: 'name' }],
  ['category', { field: 'category' }],
  ['operationType', { field: 'operation_type' }],
  ['paymentData.paymentMethod', { field: 'payment_method' }],
  ['merchant.cnpj', { field: 'merchant_document' }],
  ['merchant.name', { field: 'merchant_name' }],
]);

/** `.path == "text"`, then the end or `and`. */
const COMPARISON = /\s*((?:\.[A-Za-z_]\w*)+)\s*==\s*("(?:[^"\\]|\\.)*")\s*(?:$|and(?=[\s.]))/y;

function comparisons(expression: string): { path: string; value: string }[] | null {
  const found: { path: string; value: string }[] = [];
  COMPARISON.lastIndex = 0;
  while (COMPARISON.lastIndex < expression.length) {
    const match = COMPARISON.exec(expression);
    if (!match) return null;
    try {
      found.push({ path: match[1]!.slice(1), value: JSON.parse(match[2]!) as string });
    } catch {
      return null;
    }
  }
  return found;
}

/**
 * The field rule an expression stands for; null when it is anything but known fields compared with a text, joined by `and`.
 * `maybePhone`: its document may be a phone number, so a stored row has to show that it is one.
 */
export function convertMetadataCondition(expression: string): { conditions: FieldConditions; maybePhone: boolean } | null {
  const parts = comparisons(expression);
  if (!parts) return null;
  const raw: FieldConditions = {};
  let maybePhone = false;
  for (const { path, value } of parts) {
    const target = TARGETS.get(path);
    if (!target) return null;
    for (const [field, wanted] of [[target.field, value], ['direction', target.direction]] as const) {
      if (wanted === undefined) continue;
      if (raw[field] !== undefined && raw[field] !== wanted) return null;
      raw[field] = wanted;
    }
    if (path === FILE_DOCUMENT && /^\d+$/.test(value.trim())) maybePhone = true;
  }
  const read = readConditions(raw);
  return read.ok ? { conditions: read.conditions, maybePhone } : null;
}
