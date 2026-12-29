/**
 * Pure rules of the Renaming card of Manage Payees: the editor reducer (one
 * draft per rule row, a "new rule" row, per-row saving and error state), what
 * a commit sends, and the "Apply to past transactions" summary lines.
 * Wire-typed (PayeeAdminRow), so it lives beside the screen.
 */

import { labels } from '@shared/i18n';
import type { PayeeRuleMatchType } from '@shared/domain/payee-rule-match';
import { transferPayeeName } from '@shared/domain/transfers';

import type { RenameRuleBody, RenameRulePreview, RenameRuleRevertResult, RenameRuleRow, UnconvertedRule } from '@/budget/data/api';
import type { PayeeAdminRow } from '@/budget/data/rows';
import { displaySystemName, matchesSystemName } from '@/domain/systemNames';
import type { Account } from '@/domain/types';
import { fieldRuleProblem } from '@/domain/fieldRule';
import { t } from './i18n';

/** Display labels of the match types in the active language. */
export const RULE_MATCH_LABEL: Record<PayeeRuleMatchType, string> = labels(t, {
  is: 'rule.is',
  starts_with: 'rule.startsWith',
  ends_with: 'rule.endsWith',
  contains: 'rule.contains',
  field: 'rule.field',
  metadata: 'rule.metadata',
});

/** Picker order of the match types. An old `metadata` rule is shown, never chosen. */
export const RULE_MATCH_ORDER: readonly PayeeRuleMatchType[] = ['is', 'starts_with', 'ends_with', 'contains', 'field'];

/** The type typed into the matcher, when it is exactly one of the labels (active language or English). */
export function ruleMatchFromLabel(text: string): PayeeRuleMatchType | undefined {
  const typed = text.trim().toLowerCase();
  return RULE_MATCH_ORDER.find(
    (m) => RULE_MATCH_LABEL[m].toLowerCase() === typed || m.replace('_', ' ') === typed,
  );
}

// --- field rules -----------------------------------------------------------------

/** What is wrong with a rule's condition, or null. A text can be anything; a field rule must be one that can fire. */
function conditionProblem(fields: RuleFields): string | null {
  return fields.matchType === 'field' ? fieldRuleProblem(fields.condition) : null;
}

/** The fields after another match type is picked. A text is no field condition and the other way round, so crossing over starts empty. */
export function withMatchType(fields: RuleFields, matchType: PayeeRuleMatchType): RuleFields {
  const crosses = (fields.matchType === 'field') !== (matchType === 'field');
  return { matchType, condition: crosses ? '' : fields.condition };
}

// --- old rules that could not be converted -------------------------------------------

/** Why an old rule was not converted, in words. */
export function unconvertedReason(reason: UnconvertedRule['reason']): string {
  switch (reason) {
    case 'not_a_comparison':
      return t('old.reason.notAComparison');
    case 'field_not_kept':
      return t('old.reason.fieldNotKept');
    case 'both_sides':
      return t('old.reason.bothSides');
    case 'own_side':
      return t('old.reason.ownSide');
    case 'other_party_unknown':
      return t('old.reason.otherPartyUnknown');
    case 'value_unreadable':
      return t('old.reason.valueUnreadable');
    case 'value_hidden':
      return t('old.reason.valueHidden');
    case 'maybe_phone':
      return t('old.reason.maybePhone');
    case 'different_rows':
      return t('old.reason.differentRows');
    case 'same_rule_exists':
      return t('old.reason.sameRuleExists');
    case 'same_rule_other_payee':
      return t('old.reason.sameRuleOtherPayee');
    case 'changes_winner':
      return t('old.reason.changesWinner');
    case 'not_proven':
      return t('old.reason.notProven');
    case 'not_checked':
      return t('old.reason.notChecked');
  }
}

/** What the person can do about it, or null: nothing yet. */
export function unconvertedAdvice(reason: UnconvertedRule['reason']): string | null {
  switch (reason) {
    case 'not_checked':
      return null;
    case 'same_rule_exists':
      return t('old.do.remove');
    case 'same_rule_other_payee':
      return t('old.do.onePayee');
    case 'not_proven':
      return t('old.do.wait');
    case 'maybe_phone':
      return t('old.do.phone');
    case 'not_a_comparison':
    case 'field_not_kept':
      return t('old.do.textOrField');
    case 'own_side':
      return t('old.do.otherParty');
    case 'other_party_unknown':
      return t('old.do.holder');
    case 'value_hidden':
      return t('old.do.hidden');
    default:
      return t('old.do.field');
  }
}

// --- editor state -----------------------------------------------------------

/** The editable fields of one rule row. */
export interface RuleFields {
  matchType: PayeeRuleMatchType;
  condition: string;
}

/** A stored rule, as the payee row lists it. */
export interface SavedRule {
  id: string;
  match_type: PayeeRuleMatchType;
  condition: string;
  weight?: number;
  /** The expression a rule on the bank data comes from: what it is judged by. */
  old_condition?: string;
}

/** The body that puts a removed rule back as it was: one that comes from an expression is known to the server by that. */
export const restoredRule = ({ match_type, condition, weight, old_condition: expression }: SavedRule): RenameRuleBody =>
  expression ? { match_type: 'metadata', condition: expression, weight } : { match_type, condition, weight };

/** Key of the row for a rule that is not stored yet (at most one at a time). */
export const NEW_KEY = 'new';

export interface EditorState {
  /** Unsaved edits by rule id (or NEW_KEY). A key without a draft shows the stored rule. */
  drafts: Record<string, RuleFields>;
  /** Rows with a request in flight: a second commit of the same row is ignored. */
  saving: Record<string, true>;
  /** The last failure of a row, already translated. */
  errors: Record<string, string>;
}

export const EMPTY_EDITOR: EditorState = { drafts: {}, saving: {}, errors: {} };

export type EditorAction =
  | { type: 'edit'; key: string; base: RuleFields; patch: Partial<RuleFields> }
  | { type: 'openNew'; matchType?: PayeeRuleMatchType }
  | { type: 'saving'; key: string }
  | { type: 'saved'; key: string }
  | { type: 'failed'; key: string; message: string }
  | { type: 'drop'; key: string }
  | { type: 'reset' };

const without = <V>(map: Record<string, V>, key: string): Record<string, V> => {
  const { [key]: _gone, ...rest } = map;
  return rest;
};

export function editorReducer(state: EditorState, action: EditorAction): EditorState {
  switch (action.type) {
    case 'edit':
      return {
        ...state,
        drafts: { ...state.drafts, [action.key]: { ...(state.drafts[action.key] ?? action.base), ...action.patch } },
        errors: without(state.errors, action.key),
      };
    case 'openNew':
      return state.drafts[NEW_KEY]
        ? state
        : { ...state, drafts: { ...state.drafts, [NEW_KEY]: { matchType: action.matchType ?? 'contains', condition: '' } } };
    case 'saving':
      return { ...state, saving: { ...state.saving, [action.key]: true }, errors: without(state.errors, action.key) };
    case 'saved':
    case 'drop':
      return {
        drafts: without(state.drafts, action.key),
        saving: without(state.saving, action.key),
        errors: without(state.errors, action.key),
      };
    case 'failed':
      return { ...state, saving: without(state.saving, action.key), errors: { ...state.errors, [action.key]: action.message } };
    case 'reset':
      return EMPTY_EDITOR;
  }
}

export interface EditorRow {
  key: string;
  /** The stored rule's id; null for the new row. */
  ruleId: string | null;
  fields: RuleFields;
  /** The fields differ from the stored rule (always true for the new row). */
  dirty: boolean;
  saving: boolean;
  error: string | null;
  /** The condition cannot be saved as it is (a field rule still being written); the editor says what is missing. */
  problem: boolean;
}

/** The rows to render: the stored rules (oldest first, as listed) with their drafts overlaid, then the new row when open. */
export function editorRows(rules: readonly SavedRule[], state: EditorState): EditorRow[] {
  const row = (key: string, ruleId: string | null, saved: RuleFields): EditorRow => {
    const fields = state.drafts[key] ?? saved;
    return {
      key,
      ruleId,
      fields,
      dirty: ruleId === null || fields.matchType !== saved.matchType || fields.condition.trim() !== saved.condition,
      saving: !!state.saving[key],
      error: state.errors[key] ?? null,
      problem: conditionProblem(fields) !== null,
    };
  };
  const rows = rules.map((r) => row(r.id, r.id, { matchType: r.match_type, condition: r.condition }));
  if (state.drafts[NEW_KEY]) rows.push(row(NEW_KEY, null, state.drafts[NEW_KEY]));
  return rows;
}

export type CommitPlan =
  | { kind: 'none' }
  | { kind: 'invalid' }
  | { kind: 'add'; rule: { match_type: PayeeRuleMatchType; condition: string } }
  | { kind: 'update'; ruleId: string; rule: { match_type: PayeeRuleMatchType; condition: string } };

/**
 * What committing a row sends. The condition is trimmed. Nothing is sent when
 * the row has no draft, the condition is empty (an emptied stored rule is not
 * removed by accident: the row goes back to the stored rule; a new row is just
 * dropped) or nothing changed. A field rule that cannot be saved yet is
 * `invalid`: nothing is sent and the draft stays, with its problem shown.
 */
export function planCommit(rule: SavedRule | null, draft: RuleFields | undefined): CommitPlan {
  if (!draft) return { kind: 'none' };
  const condition = draft.condition.trim();
  if (condition === '') return { kind: 'none' };
  if (conditionProblem(draft) !== null) return { kind: 'invalid' };
  const next = { match_type: draft.matchType, condition };
  if (!rule) return { kind: 'add', rule: next };
  if (rule.match_type === next.match_type && rule.condition === condition) return { kind: 'none' };
  return { kind: 'update', ruleId: rule.id, rule: next };
}

// --- apply to past transactions ---------------------------------------------

type Skipped = RenameRulePreview['skipped'];

const SKIPPED_ORDER = ['edited', 'transfer', 'reconciled', 'bank_rules', 'unknown_text'] as const;

/** The reasons a matching row is left alone, with their counts; zero counts are left out. */
export function skippedLines(skipped: Skipped): string[] {
  const lines: string[] = [];
  for (const reason of SKIPPED_ORDER) {
    const count = skipped[reason];
    if (count <= 0) continue;
    switch (reason) {
      case 'edited':
        lines.push(t('apply.skipped.edited', { count }));
        break;
      case 'transfer':
        lines.push(t('apply.skipped.transfer', { count }));
        break;
      case 'reconciled':
        lines.push(t('apply.skipped.reconciled', { count }));
        break;
      case 'bank_rules':
        lines.push(t('apply.skipped.bankRules', { count }));
        break;
      case 'unknown_text':
        lines.push(t('apply.skipped.unknownText', { count }));
        break;
    }
  }
  return lines;
}

/** The toast after an apply. */
export function appliedMessage(changed: number): string {
  return changed > 0 ? t('apply.done', { count: changed }) : t('apply.doneNone');
}

/** The toast after an undo: rows put back, and the rows left as they are. */
export function revertedMessage(result: RenameRuleRevertResult): string {
  const left = result.skipped.length;
  if (result.skipped.some((s) => s.reason === 'already_reverted')) return t('apply.undone.already');
  return left > 0
    ? t('apply.undone.partial', { restored: t('apply.undone.restored', { count: result.reverted }), left: t('apply.undone.left', { count: left }) })
    : t('apply.undone', { count: result.reverted });
}

// --- list groups --------------------------------------------------------------

/** Name shown for a transfer payee: "Transfer : <the account's current name>". */
export function transferPayeeLabel(p: Pick<PayeeAdminRow, 'name' | 'transfer_account_name'>): string {
  return displaySystemName(p.transfer_account_name ? transferPayeeName(p.transfer_account_name) : p.name);
}

export interface PayeeGroups {
  /** Ordinary payees, in the order the server lists them. */
  payees: PayeeAdminRow[];
  /** Transfer payees: accounts that are open first, closed ones last; each part by account name. */
  transfers: PayeeAdminRow[];
}

/** The ids of the accounts that are closed. */
export function closedAccountIds(accounts: readonly Pick<Account, 'id' | 'group'>[]): Set<string> {
  return new Set(accounts.filter((a) => a.group === 'CLOSED').map((a) => a.id));
}

/** Split the list into the two groups, filtered by the search text (matches the stored and the displayed name). */
export function groupPayees(all: readonly PayeeAdminRow[], search: string, closed: ReadonlySet<string>): PayeeGroups {
  const q = search.trim().toLowerCase();
  const payees: PayeeAdminRow[] = [];
  const transfers: PayeeAdminRow[] = [];
  for (const p of all) {
    if (p.deleted) continue;
    if (p.transfer_account_id === null) {
      if (!q || matchesSystemName(p.name, q)) payees.push(p);
    } else if (!q || matchesSystemName(p.name, q) || transferPayeeLabel(p).toLowerCase().includes(q)) {
      transfers.push(p);
    }
  }
  const isClosed = (p: PayeeAdminRow) => (p.transfer_account_id !== null && closed.has(p.transfer_account_id) ? 1 : 0);
  transfers.sort((a, b) => isClosed(a) - isClosed(b) || transferPayeeLabel(a).localeCompare(transferPayeeLabel(b)));
  return { payees, transfers };
}

// --- keeping the payee list in step with a saved rule ----------------------------

/** The list with `rule` added to its payee (or replacing the rule of that id). */
export function withRule(list: readonly PayeeAdminRow[], rule: RenameRuleRow): PayeeAdminRow[] {
  return list.map((p) => {
    if (p.id !== rule.payee_id) return p;
    const rules = p.rename_rules ?? [];
    const next = rules.some((r) => r.id === rule.id) ? rules.map((r) => (r.id === rule.id ? rule : r)) : [...rules, rule];
    return { ...p, rename_rules: next };
  });
}

/** The list without one rule of one payee. */
export function withoutRule(list: readonly PayeeAdminRow[], payeeId: string, ruleId: string): PayeeAdminRow[] {
  return list.map((p) => (p.id === payeeId ? { ...p, rename_rules: (p.rename_rules ?? []).filter((r) => r.id !== ruleId) } : p));
}
