/**
 * Pure view rules of the Transfers tab's payee cards (budget-8l4p): how the
 * tab counts them, which accounts can be the default other side, which rows
 * have no other side at all, and the short match label of one row.
 *
 * Wire-typed, so it lives beside the screen (`*.logic.ts`).
 */

import {
  counterpartyKey,
  counterpartyOf,
  counterpartyRules,
  ownDocuments,
  type Counterparty,
} from '@shared/domain/counterparty';
import type { PayeeAnswer } from '@shared/domain/payees';

import type { RenameRuleRow, TransferAssignment, TransferPayeeGroup, TransferPayeeRow } from '@/budget/data/api';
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

/** One card on the Transfers tab: a counterparty when metadata names one, else a payee. */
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
  matched: number;
  ambiguous: number;
  unmatched: number;
  /** Matched rows of these payees that another card shows: this card's answer links them too. */
  matchedElsewhere: number;
  /** Rows of these payees the answer leaves alone because of the bank data (the server's count), listed on the card or not. */
  to_check: number;
  /** Of those, the ones the bank-data section has; they are not listed on the card. */
  in_section: number;
  /** Matched rows that may belong to another account too. */
  in_doubt: number;
  suggested_account_id: string | null;
  /** The person's own documents derived from every input row; never emit rules on them. */
  ownDocuments: ReadonlySet<string>;
}

/** One metadata rule and text fallback the group action saves. */
export interface TransferRuleDrafts {
  metadata: string[];
  text: string[];
}

/** One flattened metadata entry shown in the row's metadata viewer. */
export interface MetadataEntry {
  path: string;
  value: string;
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

/**
 * "Create the other side in account A": the rows it acts on, and how many
 * unmatched rows it leaves out because their bank data names an account of the
 * budget (the real other side is still to come from that account).
 */
export function otherSidePlan<Row extends TransferPayeeRow>(group: { rows: readonly Row[] }): { create: Row[]; leftOut: number } {
  const unmatched = group.rows.filter(isUnmatchedRow);
  const create = unmatched.filter((row) => row.bank_names.length === 0);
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
  if (row.bank_data === 'in_doubt') return t('transferPayee.rowInDoubt', { accounts: accountNames(row.also_fits) });
  if (row.matched) return row.bank_data === 'confirms' ? t('transferPayee.rowConfirmed') : t('transferPayee.rowMatched');
  if (row.bank_data === 'contradicts') {
    const accounts = accountNames((row.identity_against ?? []).flatMap((a) => a.names));
    return accounts ? t('transferPayee.rowPointsTo', { accounts }) : t('transferPayee.rowContradicted');
  }
  if (row.bank_data === 'other_pair') return t('transferPayee.rowOtherPair');
  if (row.bank_data === 'choose') return t('transferPayee.rowSeveral');
  if (row.candidate_count === 1) return t('transferPayee.rowToCheck');
  if (row.candidate_count > 0) return t('transferPayee.rowAmbiguous');
  if (row.bank_names.length > 0) return t('transferPayee.rowUnmatchedNamed', { accounts: accountNames(row.bank_names) });
  return t('transferPayee.rowUnmatched');
}

function isPluggyMetadata(metadata: Record<string, unknown> | null): boolean {
  const payload = metadata?.paymentData;
  return typeof payload === 'object' && payload !== null && !Array.isArray(payload);
}

/** The counterparty of one row, using the row's own metadata and import text. */
function rowCounterparty(row: Pick<TransferPayeeRow, 'amount' | 'metadata' | 'bank_text'>): Counterparty | null {
  const amountSign = row.amount >= 0 ? 1 : -1;
  return counterpartyOf(row.metadata, { amountSign, text: row.bank_text });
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

/**
 * Regroup the server's payee cards: rows sharing a counterparty (agency and
 * account, else an unmasked document, else the name) become one card; rows
 * with no counterparty stay grouped under their payee. A row the answer leaves
 * alone and the bank-data section offers (budget-ivus) is only counted; every
 * row an answer links is listed, and so is every row that section does not have.
 */
export function groupTransferRows(groups: readonly TransferPayeeGroup[]): TransferGroupView[] {
  const own = ownDocuments(groups.flatMap((group) => group.rows));
  interface Draft {
    key: string;
    counterparty: Counterparty | null;
    label: string;
    payees: Map<string, TransferGroupPayee>;
    rows: TransferGroupRow[];
    suggested: Map<string, number>;
  }
  const drafts = new Map<string, Draft>();
  for (const source of groups) {
    const payee: TransferGroupPayee = {
      payee_id: source.payee_id,
      payee_name: source.payee_name,
      answer: source.answer,
    };
    for (const row of source.rows) {
      if (isInSection(row)) continue;
      const cp = rowCounterparty(row);
      const cpKey = cp ? counterpartyKey(cp, { ownDocuments: own }) : null;
      const key = cpKey !== null ? `cp:${cpKey}` : `payee:${source.payee_id}`;
      let draft = drafts.get(key);
      if (!draft) {
        draft = {
          key,
          counterparty: cpKey !== null ? cp : null,
          label: cpKey !== null && cp ? counterpartyLabel(cp) : source.payee_name,
          payees: new Map(),
          rows: [],
          suggested: new Map(),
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
      };
      drafts.set(payeeKey, target);
    }
    for (const [payeeId, payee] of draft.payees) target.payees.set(payeeId, payee);
    target.rows.push(row);
    for (const [accountId, count] of draft.suggested) {
      target.suggested.set(accountId, (target.suggested.get(accountId) ?? 0) + count);
    }
  }
  // An answer is the payee's, not the card's: it also links the payee's matched rows that another card shows.
  const countOf = new Map(
    groups.map((g) => [
      g.payee_id,
      { matched: g.rows.filter((row) => row.matched).length, toCheck: g.to_check, inSection: g.rows.filter(isInSection).length },
    ]),
  );
  const views = [...drafts.values()].map((draft): TransferGroupView => {
    const rows = [...draft.rows].sort(
      (a, b) => b.date.localeCompare(a.date) || a.transaction_id.localeCompare(b.transaction_id),
    );
    const dates = rows.map((row) => row.date);
    const suggested = [...draft.suggested.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
    const matched = rows.filter((row) => row.matched).length;
    const ofPayees = (key: 'matched' | 'toCheck' | 'inSection') =>
      [...draft.payees.keys()].reduce((sum, id) => sum + (countOf.get(id)?.[key] ?? 0), 0);
    return {
      key: draft.key,
      label: draft.label,
      counterparty: draft.counterparty,
      payees: [...draft.payees.values()],
      rows,
      total: rows.reduce((sum, row) => sum + row.amount, 0),
      first_date: dates.reduce((a, b) => (a < b ? a : b)),
      last_date: dates.reduce((a, b) => (a > b ? a : b)),
      matched,
      matchedElsewhere: ofPayees('matched') - matched,
      ambiguous: rows.filter((row) => !row.matched && !isUnmatchedRow(row)).length,
      to_check: ofPayees('toCheck'),
      in_section: ofPayees('inSection'),
      in_doubt: rows.filter((row) => row.bank_data === 'in_doubt').length,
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

/** The account the card's picker starts on for a group (one payee's answer, else Jev's). */
export function groupDefaultAccount(
  group: Pick<TransferGroupView, 'payees' | 'suggested_account_id'>,
  targets: readonly Pick<Account, 'id'>[],
): string | null {
  const answer = group.payees.length === 1 ? group.payees[0]!.answer : null;
  return defaultTransferAccount({ answer, suggested_account_id: group.suggested_account_id }, targets);
}

/** A rule of an account's transfer payee as returned by the rename-rules list. */
export type SavedTransferRule = Pick<RenameRuleRow, 'id' | 'match_type' | 'condition'>;

/**
 * The metadata rules and text fallbacks that select this group's rows: one
 * condition per bank shape and direction present, built by the shared rule
 * builder so the group shown and the rule saved agree. Text fallbacks cover
 * rows whose metadata is NULL (older imports).
 */
export function groupRuleDrafts(
  group: Pick<TransferGroupView, 'rows'> & { ownDocuments?: ReadonlySet<string> },
): TransferRuleDrafts {
  const own = group.ownDocuments ?? ownDocuments(group.rows);
  const metadata = new Set<string>();
  const text = new Set<string>();
  for (const row of group.rows) {
    const amountSign = row.amount >= 0 ? 1 : -1;
    const fromMetadata = counterpartyOf(row.metadata, { amountSign });
    const cp = fromMetadata ?? counterpartyOf(row.metadata, { amountSign, text: row.bank_text });
    if (!cp) continue;
    if (fromMetadata) {
      const shape = isPluggyMetadata(row.metadata) ? 'pluggy' : 'statement';
      const built = counterpartyRules(fromMetadata, shape, amountSign, { ownDocuments: own });
      if (built.metadata) metadata.add(built.metadata);
    }
    const built = counterpartyRules(cp, 'statement', amountSign, { ownDocuments: own });
    if (built.text) text.add(built.text.condition);
  }
  return { metadata: [...metadata], text: [...text] };
}

/**
 * A counterparty group the metadata action can actually save a rule for: a
 * masked-document-only group groups rows for display, but the shared builder
 * deliberately emits no rule for a masked document (it varies between rows),
 * so its card acts as a plain Transfer instead.
 */
export function isMetadataGroup(
  group: Pick<TransferGroupView, 'counterparty' | 'rows'> & { ownDocuments?: ReadonlySet<string> },
): boolean {
  if (group.counterparty === null) return false;
  const drafts = groupRuleDrafts(group);
  return drafts.metadata.length > 0 || drafts.text.length > 0;
}

/**
 * The rules of the account's transfer payee that this group's metadata action
 * saved: exact metadata rules plus their text fallbacks. "Not a transfer"
 * removes these so future rows stop matching that account; undo adds them back.
 */
export function groupRulesToRemove(
  group: Pick<TransferGroupView, 'rows'> & { ownDocuments?: ReadonlySet<string> },
  rules: readonly SavedTransferRule[],
): SavedTransferRule[] {
  const drafts = groupRuleDrafts(group);
  const key = (matchType: string, condition: string) => `${matchType}\0${condition.trim()}`;
  const wanted = new Set<string>([
    ...drafts.metadata.map((condition) => key('metadata', condition)),
    ...drafts.text.map((condition) => key('contains', condition)),
  ]);
  return rules.filter((rule) => wanted.has(key(rule.match_type, rule.condition)));
}

/** Flatten stored metadata into path/value rows for the row's metadata viewer. */
export function metadataEntries(metadata: Record<string, unknown> | null): MetadataEntry[] {
  const entries: MetadataEntry[] = [];
  const walk = (value: unknown, path: string): void => {
    if (value === null || value === undefined) {
      entries.push({ path, value: 'null' });
    } else if (Array.isArray(value)) {
      if (value.length === 0) entries.push({ path, value: '[]' });
      value.forEach((item, index) => walk(item, `${path}[${index}]`));
    } else if (typeof value === 'object') {
      const keys = Object.keys(value as Record<string, unknown>);
      if (keys.length === 0) entries.push({ path, value: '{}' });
      for (const key of keys) walk((value as Record<string, unknown>)[key], path ? `${path}.${key}` : key);
    } else {
      entries.push({ path, value: String(value) });
    }
  };
  if (metadata) walk(metadata, '');
  return entries;
}

/** What an approval of matches by identity rested on, for the "Assigned" list. */
export function identityStepText(kind: TransferAssignment['identity_kind']): string {
  if (kind === 'full') return t('assigned.identityFull');
  if (kind === 'weak') return t('assigned.identityWeak');
  if (kind === 'partial') return t('assigned.identityPartial');
  return t('assigned.identityMixed');
}
