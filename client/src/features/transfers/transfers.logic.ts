/**
 * View rules for transfers between own accounts (budget-mit6): register chips
 * and their counts, the suggestion behind a register row, the popover's two
 * sides and "why" line, the review list rows and the bulk bar totals. Pure (wire types allowed); tested in transfers.logic.test.ts.
 */
import type { TransferLinkInput, TransferSuggestion } from '@/budget/data/api';
import { milliToCents } from '@/budget/data/mapping';
import type { Cents, Transaction } from '@/domain/types';
import { t } from './i18n';

export type RegisterChip = 'all' | 'needsCategory' | 'suggested' | 'transfers';
export type TransferLeg = TransferSuggestion['leg'];
export type CandidateLeg = TransferSuggestion['candidates'][number];
export type MatchKind = 'sure' | 'confirm' | 'choose' | 'oneSide';
export type TransferRule = NonNullable<CandidateLeg['rule']>;

/** A linked transfer leg, or an old payee-rule row waiting for its other side. */
export const isTransferRow = (tx: Pick<Transaction, 'transferAccountId' | 'transferPending'>): boolean =>
  !!tx.transferAccountId || tx.transferPending != null;

/** Rows a register chip keeps. `suggested` shows the review list instead, so rows pass through. */
export function filterByChip(rows: Transaction[], chip: RegisterChip, needsCategory: (tx: Transaction) => boolean): Transaction[] {
  if (chip === 'needsCategory') return rows.filter(needsCategory);
  if (chip === 'transfers') return rows.filter(isTransferRow);
  return rows;
}

export function chipCounts(
  rows: readonly Transaction[],
  needsCategory: (tx: Transaction) => boolean,
  suggestions: readonly TransferSuggestion[],
): Record<Exclude<RegisterChip, 'all'>, number> {
  let needs = 0;
  let transfers = 0;
  for (const tx of rows) {
    if (tx.upcoming || tx.installment) continue;
    if (needsCategory(tx)) needs += 1;
    if (isTransferRow(tx)) transfers += 1;
  }
  return { needsCategory: needs, suggested: suggestions.length, transfers };
}

/** Suggestions touching `accountId` (all of them in All Accounts). */
export function scopeSuggestions(list: readonly TransferSuggestion[], accountId: string | null): TransferSuggestion[] {
  if (!accountId) return [...list];
  return list.filter((s) => s.leg.account_id === accountId || s.candidates.some((c) => c.account_id === accountId));
}

/**
 * The suggestion a register row belongs to. One the bank data names comes first, on either side of it: the popover then offers
 * no other account and creates no row, also when an amount-only suggestion holds the same row. Within each: as its subject,
 * else in a sure match, else in one that waits.
 */
export function findSuggestion(list: readonly TransferSuggestion[], txnId: string): TransferSuggestion | undefined {
  const offers = (s: TransferSuggestion) => s.candidates.some((c) => c.transaction_id === txnId);
  const best = (of: readonly TransferSuggestion[]) =>
    of.find((s) => s.id === txnId) ?? of.find((s) => s.confidence === 'sure' && offers(s)) ?? of.find(offers);
  return best(list.filter((s) => s.identity_kind !== null)) ?? best(list);
}

/** The bank data says this candidate's account is not the other side: shown with why, never proposed. */
export const isAgainst = (c: Pick<CandidateLeg, 'identity_against'>): boolean => c.identity_against !== undefined;

/** `confirm`: a lone pair the account rules refuse, so it is never "sure": the person decides. */
export const matchKind = (s: Pick<TransferSuggestion, 'confidence' | 'basis' | 'candidates'>): MatchKind =>
  s.confidence === 'one_side' ? 'oneSide' : s.candidates.length === 1 && isAgainst(s.candidates[0]!) ? 'choose' : s.confidence === 'sure' && s.basis === 'refused' ? 'confirm' : s.confidence;

/** What the popover shows for `txnId`: the row, the proposed other side (or choices), and the link to send. */
export interface PopoverSides {
  row: TransferLeg;
  /** The single proposed other side (after a pick, for several). */
  other: CandidateLeg | TransferLeg | null;
  /** Possible other sides to pick from, when the row itself has them. */
  choices: TransferLeg[];
  /** Outflow first: [from, to]; null = no row on that side. */
  from: TransferLeg | null;
  to: TransferLeg | null;
  link: TransferLinkInput | null;
}

export function popoverSides(s: TransferSuggestion, txnId: string, pick?: string | null): PopoverSides {
  const isSubject = s.leg.transaction_id === txnId;
  const row: TransferLeg = isSubject ? s.leg : (s.candidates.find((c) => c.transaction_id === txnId) ?? s.leg);
  let other: CandidateLeg | TransferLeg | null = null;
  let choices: TransferLeg[] = [];
  if (!isSubject) {
    // Opened from the money-in row the question is the same: what is left to choose is not proposed here either.
    const open = s.confidence === 'choose' || s.candidates.some((c) => c.transaction_id === txnId && isAgainst(c));
    if (open) choices = [s.leg];
    if (!open || pick === s.leg.transaction_id) other = s.leg;
  }
  // One candidate left to choose is still a question (the bank data may speak against it): never picked for the person.
  else if (s.candidates.length === 1 && s.confidence !== 'choose' && !isAgainst(s.candidates[0]!)) other = s.candidates[0];
  else if (s.candidates.length > 0) {
    choices = s.candidates;
    other = s.candidates.find((c) => c.transaction_id === pick) ?? null;
  }
  const [from, to] = row.amount < 0 ? [row, other] : [other, row];
  return {
    row,
    other,
    choices,
    from,
    to,
    link: other ? { transaction_id: row.transaction_id, counterpart_id: other.transaction_id } : null,
  };
}

/** The candidates the popover is about: the row opened or picked, else all of them. */
export function aboutCandidates(s: TransferSuggestion, txnId: string, pick: string | null): CandidateLeg[] {
  const one = s.candidates.find((c) => c.transaction_id === txnId || c.transaction_id === pick);
  return one ? [one] : s.candidates;
}

/** A rule can be remembered when the row has a bank text and nothing speaks against the pair (the account rules, the bank data). */
export const canRemember = (s: TransferSuggestion, txnId: string, pick: string | null): boolean =>
  !!popoverSides(s, txnId, pick).row.bank_text?.trim() && s.basis !== 'refused' && !aboutCandidates(s, txnId, pick).some(isAgainst);

/** One short line for the review list: the accounts the bank data points to instead, when it names any. */
function againstReason(s: TransferSuggestion): string[] {
  const against = s.candidates.flatMap((c) => c.identity_against ?? []);
  if (against.length === 0) return [];
  const names = [...new Set(against.flatMap((a) => a.names.map((n) => n.account_name)))];
  return [names.length > 0 ? t('against.pointsTo', { accounts: names.join(', ') }) : t('against.short')];
}

export const daysBetween = (a: string, b: string): number =>
  Math.round(Math.abs(Date.parse(a.slice(0, 10)) - Date.parse(b.slice(0, 10))) / 86_400_000);

const RULE_KEYS = {
  card_outflow: 'why.refused.cardOutflow',
  card_payment_other_bank: 'why.refused.cardOtherBank',
  cash_same_bank: 'why.refused.cashSameBank',
} as const satisfies Record<TransferRule, string>;

/** One short line for the account rule a pairing breaks. */
export function ruleReason(rule: TransferRule): string {
  const key = (RULE_KEYS as Record<string, (typeof RULE_KEYS)[TransferRule] | undefined>)[rule];
  return key ? t(key) : t('why.refusedAny'); // a rule this client does not know yet
}

/** Rules of the proposed side, else of every candidate that breaks one; distinct lines, in candidate order. */
function ruleLines(s: TransferSuggestion, other: PopoverSides['other']): string[] {
  const rules = other && 'rule' in other && other.rule ? [other.rule] : s.candidates.flatMap((c) => (c.rule ? [c.rule] : []));
  return [...new Set(rules.map(ruleReason))];
}

/** Why a refused suggestion is only offered: the rule of the proposed side, else of its candidates. */
function refusedReason(s: TransferSuggestion, other: PopoverSides['other']): string {
  const lines = ruleLines(s, other);
  return lines.length > 0 ? lines.join(' / ') : t('why.refusedAny');
}

/** "same amount, same day" / "same amount, 3 days apart". */
export function spacingReason(a: string, b: string): string {
  const days = daysBetween(a, b);
  return days === 0 ? t('why.sameDay') : t('why.daysApart', { count: days });
}

/** "Why: same amount, same day · Pluggy says "…" on both sides · only candidate". */
export function whyLine(s: TransferSuggestion, sides: Pick<PopoverSides, 'row' | 'other'>): string {
  const parts: string[] = [];
  const { row, other } = sides;
  if (other) {
    parts.push(spacingReason(row.date, other.date));
    if (row.bank_label && row.bank_label === other.bank_label) parts.push(t('why.bankBoth', { label: row.bank_label }));
    else {
      for (const label of [row.bank_label, other.bank_label]) if (label) parts.push(t('why.bankOne', { label }));
    }
  } else if (row.bank_label) {
    parts.push(t('why.bankOne', { label: row.bank_label }));
  }
  if (s.basis === 'unique') parts.push(t('why.unique'));
  else if (s.basis === 'ordinal') parts.push(t('why.ordinal'));
  else if (s.basis === 'evidence') parts.push(t('why.evidence'));
  else if (s.basis === 'rule') parts.push(t('why.rule'));
  else if (s.basis === 'identity') parts.push(t('why.identity'));
  else if (s.basis === 'ambiguous') parts.push(t('why.ambiguous', { count: s.candidates.length }));
  else if (s.basis === 'refused') parts.push(refusedReason(s, other));
  else parts.push(t('why.unmatched'));
  if (s.basis !== 'refused' && other && 'rule' in other && other.rule) parts.push(ruleReason(other.rule));
  if (s.basis !== 'refused' && s.confidence === 'sure' && (!row.untouched || (other && !other.untouched))) parts.push(t('why.edited'));
  return `${t('why.label')} ${parts.join(' · ')}`;
}

/** One row of the "Looks like a transfer" review list. */
export interface ReviewRow {
  id: string;
  date: string;
  match: MatchKind;
  from: TransferLeg | null;
  to: TransferLeg | null;
  /** Several possible other sides still to pick from. */
  choices: TransferLeg[];
  /** Absolute amount, cents. */
  amount: Cents;
  link: TransferLinkInput | null;
  /** Rows "Not transfers" marks: both legs of a sure pair, else the subject row. */
  dismissIds: string[];
  /** The subject row's payee (accessibility label). */
  payee: string;
  /** A pair the account rules refuse or the bank data contradicts: never ticked by Select all. */
  needsConfirm: boolean;
  /** The account rule(s) a refused suggestion or refused candidate breaks, one short line; null when none. */
  reason: string | null;
}

export function reviewRow(s: TransferSuggestion, pick?: string | null): ReviewRow {
  const sides = popoverSides(s, s.leg.transaction_id, pick);
  const match = matchKind(s);
  return {
    id: s.id,
    date: s.leg.date,
    match,
    from: sides.from,
    to: sides.to,
    choices: sides.other ? [] : sides.choices,
    amount: Math.abs(milliToCents(s.leg.amount)),
    link: sides.link,
    dismissIds: s.confidence === 'sure' ? [s.leg.transaction_id, ...s.candidates.map((c) => c.transaction_id)] : [s.leg.transaction_id],
    payee: s.leg.payee_name ?? '',
    needsConfirm: match === 'confirm' || s.candidates.some(isAgainst),
    reason:
      s.basis === 'refused'
        ? refusedReason(s, sides.other)
        : [...ruleLines(s, sides.other), ...againstReason(s)].join(' / ') || null,
  };
}

/** Bulk bar: how many are selected, money out / in (cents) and the links that can be sent now. */
export function bulkSummary(rows: readonly ReviewRow[]): {
  count: number;
  out: Cents;
  in: Cents;
  links: TransferLinkInput[];
  dismissIds: string[];
  /** Selected pairs the account rules refuse (linked only because they were ticked by hand). */
  needConfirm: number;
} {
  let out = 0;
  let inn = 0;
  for (const r of rows) {
    if (r.from) out += r.amount;
    if (r.to) inn += r.amount;
  }
  return {
    count: rows.length,
    out,
    in: inn,
    links: rows.flatMap((r) => (r.link ? [r.link] : [])),
    dismissIds: [...new Set(rows.flatMap((r) => r.dismissIds))],
    needConfirm: rows.filter((r) => r.match === 'confirm').length,
  };
}

/** Select all ticks every row except the refused pairs (those need a deliberate tick); ticked-by-hand ones stay. */
export function selectAllRows(rows: readonly ReviewRow[], selected: ReadonlySet<string>): Set<string> {
  return new Set(rows.filter((r) => !r.needsConfirm || selected.has(r.id)).map((r) => r.id));
}

/** The header checkbox is on when every row Select all would tick is ticked. */
export function allSelected(rows: readonly ReviewRow[], selected: ReadonlySet<string>): boolean {
  const ticks = rows.filter((r) => !r.needsConfirm);
  return ticks.length > 0 && ticks.every((r) => selected.has(r.id));
}

/** Toast after linking pairs: "3 linked as transfers". */
export function linkedToast(result: { linked: string[] }): string {
  return t('toast.linked', { count: Math.round(result.linked.length / 2) });
}

/**
 * Toast after an assignment: "3 assigned to Empresa as transfers", plus "rule
 * saved" when it remembered a new rule ("rule already there" when the account's
 * transfer payee held it).
 */
export function assignedToast(result: { linked: number; rule_id: string | null; rule_created: boolean }, accountName: string): string {
  const assigned = t('toast.assigned', { count: result.linked, account: accountName });
  if (!result.rule_id) return assigned;
  return `${assigned} · ${result.rule_created ? t('toast.ruleSaved') : t('toast.ruleKept')}`;
}

/** Toast after an assignment was taken back: how many rows came back, and the rule when it went. */
export function undoneToast(result: { unlinked: number; skipped: number; rule_removed: boolean }): string {
  const parts = [t('toast.assignmentUndone', { count: result.unlinked })];
  if (result.rule_removed) parts.push(t('toast.ruleRemoved'));
  if (result.skipped > 0) parts.push(t('toast.undoSkipped', { count: result.skipped }));
  return parts.join(' · ');
}

/** One card of the matcher's suggestions: an account pair (and payee) asked as one question. */
export interface SuggestionPairView {
  key: string;
  /** The account the money leaves; null while that side is still to pick. */
  fromAccount: string | null;
  /** The account the money lands in; null while that side is still to pick. */
  toAccount: string | null;
  payee: string;
  /** The money the pair moves, absolute cents. */
  total: Cents;
  rows: ReviewRow[];
}

/**
 * The matcher's suggestions as the pair cards Jev's answers get: one card per
 * account pair and payee, most rows first, so the page's two halves read the
 * same. A suggestion whose other side is still to pick joins its own card,
 * named by the side that is known.
 */
export function suggestionPairs(suggestions: readonly TransferSuggestion[]): SuggestionPairView[] {
  const byKey = new Map<string, SuggestionPairView>();
  for (const suggestion of suggestions) {
    const row = reviewRow(suggestion);
    const fromAccount = row.from?.account_name ?? null;
    const toAccount = row.to?.account_name ?? null;
    const key = `${fromAccount}\u0000${toAccount}\u0000${row.payee}`;
    const pair = byKey.get(key);
    if (pair) {
      pair.rows.push(row);
      pair.total += row.amount;
    } else {
      byKey.set(key, { key, fromAccount, toAccount, payee: row.payee, total: row.amount, rows: [row] });
    }
  }
  return [...byKey.values()].sort((a, b) => b.rows.length - a.rows.length);
}
