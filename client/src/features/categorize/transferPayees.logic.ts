/**
 * Pure view rules of the Transfers tab's payee cards (budget-8l4p): how the
 * tab counts them, which accounts can be the default other side, which rows
 * have no other side at all, and the short match label of one row.
 *
 * Wire-typed, so it lives beside the screen (`*.logic.ts`).
 */

import {
  accountInText,
  asksOwnDocumentOnly,
  counterpartyKey,
  counterpartyOf,
  counterpartyRule,
  ownDocuments,
  type Counterparty,
} from '@shared/domain/counterparty';
import { normalizeAccountNumber } from '@shared/domain/bank-identity';
import { NO_BANK_FIELDS, fieldRuleHolds, fieldRuleText, parseFieldRule, type BankFields } from '@shared/domain/field-rule';
import type { PayeeAnswer } from '@shared/domain/payees';
import { cardLinks } from '@shared/domain/transfers';

import type { RenameRuleBody, RenameRuleRow, TransferAssignment, TransferPayeeGroup, TransferPayeeRow } from '@/budget/data/api';
import { restoredRule } from '@/budget/data/restoredRule';
import type { PayeeAdminRow } from '@/budget/data/rows';
import type { Account } from '@/domain/types';

import { t } from './i18n';

/** One row of a Transfers-tab group, with the payee it came from. */
export interface TransferGroupRow extends TransferPayeeRow {
  payee_id: string;
  payee_name: string;
}

/** A payee and its standing answer inside a group (a counterparty group can span payees). */
export interface TransferGroupPayee {
  payee_id: string;
  payee_name: string;
  answer: PayeeAnswer | null;
}

/** One card on the Transfers tab: a counterparty when the bank data names one, else a payee. */
export interface TransferGroupView {
  key: string;
  label: string;
  /** The counterparty shared by every row, when the group is one. */
  counterparty: Counterparty | null;
  payees: TransferGroupPayee[];
  rows: TransferGroupRow[];
  total: number;
  first_date: string;
  last_date: string;
  /**
   * "Transfer" here is the payee's standing answer: the card has every row of one payee, and none of the payee's rows, on
   * the page or answered before, had a counterparty card. On any other card it
   * answers for the card's rows only (budget-5bjy), because a payee can be on several cards.
   */
  answersPayee: boolean;
  /** Names of the payees here that are on other cards too. */
  sharedPayees: string[];
  /** A payee here has counterparties with cards of their own, now or before. */
  hasCounterparties: boolean;
  /** The rows "Transfer" links. */
  linked: ReadonlySet<string>;
  /** How many those are. */
  matched: number;
  ambiguous: number;
  unmatched: number;
  /** Rows of this card "Transfer" leaves alone because of the bank data, listed or not. */
  to_check: number;
  /** Of those, the ones the bank-data section has. */
  in_section: number;
  /** Rows "Transfer" links though they may belong to another account too (`answersPayee` only: a card's own answer leaves them). */
  in_doubt: number;
  /** The account this counterparty's rule is saved on. */
  saved_account_id: string | null;
  suggested_account_id: string | null;
  /** The person's own documents derived from every input row; never emit rules on them. */
  ownDocuments: ReadonlySet<string>;
}

/** The rules a group action saves: conditions of `field` rules, and patterns of `contains` rules. */
export interface TransferRuleDrafts {
  field: string[];
  text: string[];
}

/** The Transfers tab's count: payees with waiting rows, and those rows. */
export interface TransferPayeeCount {
  payees: number;
  transactions: number;
}

export function payeeCount(groups: readonly Pick<TransferPayeeGroup, 'rows'>[]): TransferPayeeCount {
  return {
    payees: groups.length,
    transactions: groups.reduce((sum, g) => sum + g.rows.length, 0),
  };
}

/**
 * "12 payees / 340 transactions": the one way the tab is counted, wherever it
 * appears (the tab label, the header subtitle, the empty-queue note).
 */
export function transferCountLabel(count: TransferPayeeCount, loading = false): string {
  if (loading) return t('transferPayee.loading');
  return t('transferPayee.count', {
    payees: t('transferPayee.payees', { count: count.payees }),
    transactions: t('transferPayee.transactions', { count: count.transactions }),
  });
}

/** Accounts a missing other side can be created in: open, on budget, not closed. */
export function targetAccounts(accounts: readonly Account[]): Account[] {
  return accounts.filter((a) => a.onBudget && a.group !== 'CLOSED');
}

/**
 * The account the card's "Transfer with" picker starts on: the payee's current
 * default account when it is a usable target, else the account Jev suggests
 * for its unmatched rows, else none.
 */
export function defaultTransferAccount(
  group: Pick<TransferPayeeGroup, 'answer' | 'suggested_account_id'>,
  targets: readonly Pick<Account, 'id'>[],
): string | null {
  const usable = (id: string | null | undefined): id is string => !!id && targets.some((a) => a.id === id);
  if (group.answer?.kind === 'transfer' && usable(group.answer.account_id)) return group.answer.account_id;
  return usable(group.suggested_account_id) ? group.suggested_account_id : null;
}

/** A row with no possible other side in the budget, also by the bank data. */
export function isUnmatchedRow(row: Pick<TransferPayeeRow, 'matched' | 'candidate_count' | 'bank_data'>): boolean {
  return !row.matched && row.candidate_count === 0 && row.bank_data === null;
}

/** Left alone by the answer and offered in the bank-data section: the card counts it and does not list it. */
const isInSection = (row: Pick<TransferPayeeRow, 'matched' | 'identity_suggestion_id'>): boolean => !row.matched && row.identity_suggestion_id !== null;

/** The accounts the row's bank data names; an API one version behind does not send them. */
export const namesOf = (row: { bank_names?: TransferPayeeRow['bank_names'] }): TransferPayeeRow['bank_names'] => row.bank_names ?? [];

/**
 * "Create the other side in account A": the rows it acts on, and how many
 * unmatched rows it leaves out because their bank data names an account of the
 * budget (the real other side is still to come from that account).
 */
export function otherSidePlan<Row extends TransferPayeeRow>(group: { rows: readonly Row[] }): { create: Row[]; leftOut: number } {
  const unmatched = group.rows.filter(isUnmatchedRow);
  const create = unmatched.filter((row) => namesOf(row).length === 0);
  return { create, leftOut: unmatched.length - create.length };
}

/** What creating the other sides did; the server may leave out more rows than the card knew of. */
export function peersResultText({ created, skipped }: { created: number; skipped: number }, account: string): string {
  const parts = [
    ...(created > 0 ? [t('transferPayee.peersToast', { count: created, account })] : []),
    ...(skipped > 0 ? [t('transferPayee.peersSkipped', { count: skipped })] : []),
  ];
  return parts.join('. ');
}

const accountNames = (accounts: readonly { account_name: string }[]): string => [...new Set(accounts.map((a) => a.account_name))].join(', ');

/** Short match label of one row on the card. */
export function rowMatchLabel(row: Pick<TransferPayeeRow, 'matched' | 'candidate_count' | 'bank_data' | 'also_fits' | 'identity_against' | 'bank_names'>): string {
  if (row.bank_data === 'in_doubt') {
    const accounts = accountNames(row.also_fits);
    // With `identity_against` the bank data names only those accounts, not the one of the matching row.
    return row.identity_against ? t('transferPayee.rowMayMean', { accounts }) : t('transferPayee.rowInDoubt', { accounts });
  }
  if (row.matched) return row.bank_data === 'confirms' ? t('transferPayee.rowConfirmed') : t('transferPayee.rowMatched');
  if (row.bank_data === 'contradicts') {
    const accounts = accountNames((row.identity_against ?? []).flatMap((a) => a.names));
    return accounts ? t('transferPayee.rowPointsTo', { accounts }) : t('transferPayee.rowContradicted');
  }
  if (row.bank_data === 'other_pair') return t('transferPayee.rowOtherPair');
  if (row.bank_data === 'choose') return t('transferPayee.rowSeveral');
  if (row.candidate_count === 1) return t('transferPayee.rowToCheck');
  if (row.candidate_count > 0) return t('transferPayee.rowAmbiguous');
  if (namesOf(row).length > 0) return t('transferPayee.rowUnmatchedNamed', { accounts: accountNames(namesOf(row)) });
  return t('transferPayee.rowUnmatched');
}

/** The label of a row on its card: a row can have a match that another row of the card takes. */
export function cardRowLabel(group: Pick<TransferGroupView, 'linked'>, row: TransferGroupRow): string {
  const taken = row.matched && row.bank_data !== 'in_doubt' && !group.linked.has(row.transaction_id);
  return taken ? t('transferPayee.rowTaken') : rowMatchLabel(row);
}

/** A readable label for a counterparty group. */
export function counterpartyLabel(cp: Counterparty): string {
  if (cp.agency && cp.account) {
    return t('transferPayee.cpAgencyAccount', { agency: cp.agency, account: cp.account });
  }
  if (cp.document) return t('transferPayee.cpDocument', { document: cp.document });
  if (cp.agency) return t('transferPayee.cpAgency', { agency: cp.agency });
  if (cp.account) return t('transferPayee.cpAccount', { account: cp.account });
  if (cp.name) return cp.name;
  return '';
}

/** The person's own documents: on our own side of the rows, and those the server knows from the accounts' bank details. */
function ownDocumentsOf(rows: readonly Pick<TransferPayeeRow, 'bank_fields' | 'other_party_is_own'>[]): Set<string> {
  return ownDocuments(
    rows.map((row) => row.bank_fields),
    rows.flatMap((row) => (row.other_party_is_own && row.bank_fields.document ? [row.bank_fields.document] : [])),
  );
}

/**
 * Regroup the server's payee cards: rows sharing a counterparty (agency and
 * account, else an unmasked document, else the name) become one card; rows
 * with no counterparty stay grouped under their payee. A row the answer leaves
 * alone and the bank-data section offers (budget-ivus) is only counted; every
 * row an answer links is listed, and so is every row that section does not have.
 * `transferPayees`: the accounts' transfer payees with their rules, to find the account a counterparty was answered with.
 */
export function groupTransferRows(sent: readonly TransferPayeeGroup[], transferPayees: readonly Pick<PayeeAdminRow, 'transfer_account_id' | 'rename_rules'>[] = []): TransferGroupView[] {
  // An API one version behind sends no bank fields: its rows then group by their text, else by payee.
  const groups = sent.map((group) => ({ ...group, rows: group.rows.map((row) => ({ ...row, bank_fields: row.bank_fields ?? NO_BANK_FIELDS })) }));
  const own = ownDocumentsOf(groups.flatMap((group) => group.rows));
  interface Draft {
    key: string;
    counterparty: Counterparty | null;
    label: string;
    payees: Map<string, TransferGroupPayee>;
    rows: TransferGroupRow[];
    suggested: Map<string, number>;
    /** Rows of this card that only the bank-data section lists. */
    inSection: number;
  }
  const drafts = new Map<string, Draft>();
  const keyOf = (row: TransferPayeeRow, payeeId: string) => {
    const cp = counterpartyOf(row.bank_fields, row.bank_text);
    const cpKey = cp ? counterpartyKey(cp, { ownDocuments: own }) : null;
    return cpKey === null ? { key: `payee:${payeeId}`, cp: null } : { key: `cp:${cpKey}`, cp };
  };
  for (const source of groups) {
    const payee: TransferGroupPayee = {
      payee_id: source.payee_id,
      payee_name: source.payee_name,
      answer: source.answer,
    };
    for (const row of source.rows) {
      if (isInSection(row)) continue;
      const { key, cp } = keyOf(row, source.payee_id);
      let draft = drafts.get(key);
      if (!draft) {
        draft = {
          key,
          counterparty: cp,
          label: cp ? counterpartyLabel(cp) : source.payee_name,
          payees: new Map(),
          rows: [],
          suggested: new Map(),
          inSection: 0,
        };
        drafts.set(key, draft);
      }
      draft.payees.set(source.payee_id, payee);
      draft.rows.push({
        ...row,
        payee_id: source.payee_id,
        payee_name: source.payee_name,
      });
      if (source.suggested_account_id) {
        draft.suggested.set(source.suggested_account_id, (draft.suggested.get(source.suggested_account_id) ?? 0) + 1);
      }
    }
  }
  // A counterparty needs at least two rows: a one-row counterparty card is
  // noise, so its row joins the payee card for that row's payee.
  for (const [key, draft] of [...drafts]) {
    if (draft.counterparty === null || draft.rows.length !== 1) continue;
    drafts.delete(key);
    const row = draft.rows[0]!;
    const payeeKey = `payee:${row.payee_id}`;
    let target = drafts.get(payeeKey);
    if (!target) {
      target = {
        key: payeeKey,
        counterparty: null,
        label: row.payee_name,
        payees: new Map(),
        rows: [],
        suggested: new Map(),
        inSection: 0,
      };
      drafts.set(payeeKey, target);
    }
    for (const [payeeId, payee] of draft.payees) target.payees.set(payeeId, payee);
    target.rows.push(row);
    for (const [accountId, count] of draft.suggested) {
      target.suggested.set(accountId, (target.suggested.get(accountId) ?? 0) + count);
    }
  }
  for (const source of groups) {
    for (const row of source.rows.filter(isInSection)) {
      const draft = drafts.get(keyOf(row, source.payee_id).key) ?? drafts.get(`payee:${source.payee_id}`);
      if (draft) draft.inSection += 1;
    }
  }
  // An API one version behind does not say: then no card answers for the payee.
  const withCounterparties = new Set(groups.filter((g) => g.has_counterparties !== false).map((g) => g.payee_id));
  const cardsOf = new Map<string, number>();
  for (const draft of drafts.values()) for (const id of draft.payees.keys()) cardsOf.set(id, (cardsOf.get(id) ?? 0) + 1);
  const views = [...drafts.values()].map((draft): TransferGroupView => {
    const rows = [...draft.rows].sort(
      (a, b) => b.date.localeCompare(a.date) || a.transaction_id.localeCompare(b.transaction_id),
    );
    const dates = rows.map((row) => row.date);
    const suggested = [...draft.suggested.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
    const payees = [...draft.payees.values()];
    const sharedPayees = payees.filter((p) => cardsOf.get(p.payee_id)! > 1).map((p) => p.payee_name);
    const hasCounterparties = payees.some((p) => withCounterparties.has(p.payee_id));
    const answersPayee = draft.counterparty === null && sharedPayees.length === 0 && !hasCounterparties;
    const inDoubt = rows.filter((row) => row.bank_data === 'in_doubt');
    const linked = answersPayee ? new Set(rows.filter((row) => row.matched).map((row) => row.transaction_id)) : linkedByCard(rows);
    // Listed rows the answer leaves alone because of the bank data; those in the section come on top.
    const left = rows.filter((row) => row.bank_data !== null && !row.matched).length;
    const doubtLeft = answersPayee ? [] : inDoubt;
    return {
      key: draft.key,
      label: draft.label,
      counterparty: draft.counterparty,
      payees,
      rows,
      total: rows.reduce((sum, row) => sum + row.amount, 0),
      first_date: dates.reduce((a, b) => (a < b ? a : b)),
      last_date: dates.reduce((a, b) => (a > b ? a : b)),
      answersPayee,
      sharedPayees,
      hasCounterparties,
      linked,
      matched: linked.size,
      ambiguous: rows.filter((row) => !row.matched && !isUnmatchedRow(row)).length,
      to_check: draft.inSection + left + doubtLeft.length,
      in_section: draft.inSection + doubtLeft.filter((row) => row.identity_suggestion_id !== null).length,
      in_doubt: answersPayee ? inDoubt.length : 0,
      saved_account_id: savedAccount({ counterparty: draft.counterparty, rows, ownDocuments: own }, transferPayees),
      unmatched: rows.filter(isUnmatchedRow).length,
      suggested_account_id: suggested,
      ownDocuments: own,
    };
  });
  return views.sort(
    (a, b) =>
      b.rows.length - a.rows.length ||
      a.label.localeCompare(b.label) ||
      a.key.localeCompare(b.key),
  );
}

/** The rows a card's own "Transfer" links, as the server does (`budget_transfers_answer_rows`): never a pair in doubt. */
function linkedByCard(rows: readonly TransferGroupRow[]): Set<string> {
  const partners = new Map(rows.map((row) => [row.transaction_id, row.bank_data === 'in_doubt' ? null : row.match_transaction_id]));
  return cardLinks([...partners.keys()], (id) => partners.get(id)).linked;
}

/** The account whose transfer payee has a rule this card saves. */
function savedAccount(group: Pick<TransferGroupView, 'counterparty' | 'rows' | 'ownDocuments'>, transferPayees: readonly Pick<PayeeAdminRow, 'transfer_account_id' | 'rename_rules'>[]): string | null {
  if (!canSaveRule(group)) return null;
  return transferPayees.find((p) => p.transfer_account_id !== null && savedRules(group, p.rename_rules ?? []).length > 0)?.transfer_account_id ?? null;
}

/** The account the card's picker starts on: its own rule's, else the payee's answer when the payee has no card but this one, else Jev's. */
export function groupDefaultAccount(
  group: Pick<TransferGroupView, 'payees' | 'sharedPayees' | 'hasCounterparties' | 'saved_account_id' | 'suggested_account_id'>,
  targets: readonly Pick<Account, 'id'>[],
): string | null {
  if (group.saved_account_id !== null && targets.some((a) => a.id === group.saved_account_id)) return group.saved_account_id;
  const answer = group.payees.length === 1 && group.sharedPayees.length === 0 && !group.hasCounterparties ? group.payees[0]!.answer : null;
  return defaultTransferAccount({ answer, suggested_account_id: group.suggested_account_id }, targets);
}

/** A rule of an account's transfer payee as returned by the rename-rules list. */
export type SavedTransferRule = Pick<RenameRuleRow, 'id' | 'match_type' | 'condition' | 'old_condition'> & { weight?: number };

type RuleGroup = Pick<TransferGroupView, 'rows'> & { ownDocuments?: ReadonlySet<string> };

/**
 * The rules that select this group's rows: one field rule per way the bank data names the counterparty. A row whose
 * bank data gives no branch and account, only its text does, gets a text rule on that account.
 */
export function groupRuleDrafts(group: RuleGroup): TransferRuleDrafts {
  const own = group.ownDocuments ?? ownDocumentsOf(group.rows);
  const field = new Set<string>();
  const text = new Set<string>();
  for (const row of group.rows) {
    const known = counterpartyOf(row.bank_fields);
    const rule = known && counterpartyRule(known, { ownDocuments: own });
    if (rule) field.add(fieldRuleText(rule));
    if (known?.agency && known.account) continue;
    const spelled = accountInText(row.bank_text);
    // eslint-disable-next-line budget-i18n/no-untranslated-string -- the bank's own words, matched in its text
    if (spelled) text.add(`Conta: ${spelled.account}`);
  }
  return { field: [...field], text: [...text] };
}

/**
 * Can this group's action save a rule? A group known only by a masked document or a name is grouped for display, but
 * that says too little for a rule, so its card acts as a plain Transfer.
 */
export function canSaveRule(group: Pick<TransferGroupView, 'counterparty' | 'rows'> & { ownDocuments?: ReadonlySet<string> }): boolean {
  if (group.counterparty === null) return false;
  const drafts = groupRuleDrafts(group);
  return drafts.field.length > 0 || drafts.text.length > 0;
}

/**
 * What a rule on the bank data says about who the other party is, in every form a version of the app saved it: without
 * the direction and source a converted rule may also ask for, and without the document a masked account number has now.
 */
function partyForms(condition: string): string[] {
  const parsed = parseFieldRule(condition);
  if (!parsed.ok) return [];
  const { direction: _direction, source: _source, ...party } = parsed.conditions;
  const { document, ...account } = party;
  const byAccount = document !== undefined && account.branch !== undefined && account.account_number !== undefined;
  return byAccount ? [fieldRuleText(party), fieldRuleText(account)] : [fieldRuleText(party)];
}

/** An account number for comparing: a masked one is only ever the same masked text. */
const accountKey = (value: string): string => (value.includes('*') ? (normalizeAccountNumber(value) ?? value) : value.replace(/\D+/g, '').replace(/^0+(?=\d)/, ''));

/** Does this rule send one of these rows, which name the person's own document and no account, to the account by that document? */
function holdsByOwnDocument(condition: string, rows: readonly BankFields[]): boolean {
  const parsed = parseFieldRule(condition);
  if (!parsed.ok) return false;
  const { direction: _direction, source: _source, ...party } = parsed.conditions;
  return rows.some((row) => row.document !== null && asksOwnDocumentOnly(party, [row.document]) && fieldRuleHolds(party, row));
}

/**
 * The rules of the account's transfer payee that "Not a transfer" removes, so future rows stop matching that account, each
 * with the body that puts it back on undo: the ones this group's action saved, now or in an older version (which also
 * saved a "Conta: ..." text rule beside every rule on the bank data), and those that take its rows by an own document, which
 * no action saves any more.
 */
export function groupRulesToRemove(group: RuleGroup & Pick<TransferGroupView, 'counterparty'>, rules: readonly SavedTransferRule[]): { id: string; restore: RenameRuleBody }[] {
  const own = group.ownDocuments ?? ownDocumentsOf(group.rows);
  const ownRows = group.rows.map((row) => row.bank_fields).filter((fields) => {
    const cp = counterpartyOf(fields);
    return cp !== null && counterpartyKey(cp, { ownDocuments: own }) === null;
  });
  const saved = new Set(canSaveRule(group) ? savedRules(group, rules) : []);
  return rules
    .filter((rule) => saved.has(rule) || (rule.match_type === 'field' && holdsByOwnDocument(rule.condition, ownRows)))
    .map((rule) => ({ id: rule.id, restore: restoredRule(rule) }));
}

function savedRules(group: RuleGroup, rules: readonly SavedTransferRule[]): SavedTransferRule[] {
  const fields = new Set(groupRuleDrafts(group).field.flatMap(partyForms));
  const accounts = new Set(
    group.rows.flatMap((row) => {
      const account = counterpartyOf(row.bank_fields, row.bank_text)?.account;
      return account ? [accountKey(account)] : [];
    }),
  );
  return rules.filter((rule) => {
    if (rule.match_type === 'field') return fields.has(partyForms(rule.condition)[0] ?? '');
    const account = rule.match_type === 'contains' ? /^Conta: ([\d*-]+)$/.exec(rule.condition.trim())?.[1] : undefined;
    return account !== undefined && accounts.has(accountKey(account));
  });
}

/** What an approval of matches by identity rested on, for the "Assigned" list. */
export function identityStepText(kind: TransferAssignment['identity_kind']): string {
  if (kind === 'full') return t('assigned.identityFull');
  if (kind === 'weak') return t('assigned.identityWeak');
  if (kind === 'partial') return t('assigned.identityPartial');
  return t('assigned.identityMixed');
}
