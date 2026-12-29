/**
 * View rules of transfers matched by identity (budget-ivus): what the bank said about the other party, field by field, the
 * groups the bulk buttons act on, and what an approval changes. Such a suggestion links two rows that exist, and only when
 * the person approves it. Pure (wire types allowed); tested in identity.logic.test.ts.
 */
import { TRANSFER_IDENTITY_PAIRS_MAX } from '@shared/contracts/budget';

import type { TransferIdentityApproveInput, TransferSuggestion } from '@/budget/data/api';

import { t } from './i18n';
import { daysBetween, type CandidateLeg, type TransferLeg } from './transfers.logic';

export type IdentityKind = NonNullable<TransferSuggestion['identity_kind']>;
export type IdentitySuggestion = TransferSuggestion & { identity_kind: IdentityKind };
export type IdentityEvidence = NonNullable<CandidateLeg['identity']>['evidence'][number];
type ComparedField = keyof IdentityEvidence['fields'];

/** Strongest first, the order the page shows them in. */
const KINDS: readonly IdentityKind[] = ['full', 'weak', 'partial'];

export const isIdentitySuggestion = (s: TransferSuggestion): s is IdentitySuggestion => s.identity_kind !== null;

/** What the bank-data section lists: what that data names, and every pair the app holds for the person because of it. The rest is by amount and date. */
export function bankSection(list: readonly TransferSuggestion[]): { listed: TransferSuggestion[]; rest: TransferSuggestion[] } {
  const inSection = (s: TransferSuggestion) => isIdentitySuggestion(s) || s.candidates.some((c) => c.waits);
  return { listed: list.filter(inSection), rest: list.filter((s) => !inSection(s)) };
}

/** Two rows an approval makes one transfer. */
export interface IdentityPair {
  leg: TransferLeg;
  candidate: CandidateLeg;
}

/** The account a bulk approval can be narrowed to: where the money went. */
export interface IdentityDestination {
  accountId: string;
  accountName: string;
  pairs: IdentityPair[];
}

export interface IdentityGroup {
  /** `held`: the bank data names neither account of the pair, so there is nothing to approve in bulk. */
  kind: IdentityKind | 'held';
  suggestions: TransferSuggestion[];
  /** What "approve all" takes: one account and one row each. A suggestion with a choice left is never in it. */
  sure: IdentityPair[];
  /** `sure` by destination, most pairs first; empty when there is only one. */
  destinations: IdentityDestination[];
}

export function identityGroups(list: readonly TransferSuggestion[]): IdentityGroup[] {
  const identity = list.filter(isIdentitySuggestion);
  const held = bankSection(list).listed.filter((s) => !isIdentitySuggestion(s));
  const named = KINDS.flatMap((kind): IdentityGroup[] => {
    const suggestions = identity.filter((s) => s.identity_kind === kind);
    if (suggestions.length === 0) return [];
    const sure = suggestions.flatMap((s) => {
      const candidate = proposedCandidate(s, null);
      return candidate ? [{ leg: s.leg, candidate }] : [];
    });
    const byAccount = new Map<string, IdentityDestination>();
    for (const pair of sure) {
      const { account_id: accountId, account_name: accountName } = pair.candidate;
      const destination = byAccount.get(accountId) ?? { accountId, accountName, pairs: [] };
      destination.pairs.push(pair);
      byAccount.set(accountId, destination);
    }
    const destinations = [...byAccount.values()].sort((a, b) => b.pairs.length - a.pairs.length || a.accountName.localeCompare(b.accountName));
    return [{ kind, suggestions, sure, destinations: destinations.length > 1 ? destinations : [] }];
  });
  return held.length > 0 ? [...named, { kind: 'held', suggestions: held, sure: [], destinations: [] }] : named;
}

/** The other side to approve: the only one of a sure suggestion, else the one the person picked (none until then). */
export function proposedCandidate(s: TransferSuggestion, pick: string | null): CandidateLeg | null {
  if (s.confidence === 'sure') return s.candidates[0] ?? null;
  return s.candidates.find((c) => c.transaction_id === pick) ?? null;
}

/** What one bulk approval takes: one request names a limited number of pairs, and each is its own step to undo. The rest stay listed. */
export const bulkPairs = (pairs: readonly IdentityPair[]): IdentityPair[] => pairs.slice(0, TRANSFER_IDENTITY_PAIRS_MAX);

/** Is every pair of an open confirmation still a sure match of its kind? When not, the person confirms something else than they read. */
export function stillOffered(list: readonly TransferSuggestion[], pairs: readonly IdentityPair[], kind: IdentityKind): boolean {
  const key = (p: IdentityPair) => `${p.leg.transaction_id} ${p.candidate.transaction_id}`;
  const now = new Set(identityGroups(list).flatMap((g) => (g.kind === kind ? g.sure.map(key) : [])));
  return pairs.every((p) => now.has(key(p)));
}

/** The row "not a transfer" marks: the one the person opened, else the suggestion's own. */
export const dismissLeg = (s: TransferSuggestion, openedId?: string): TransferLeg =>
  s.candidates.find((c) => c.transaction_id === openedId) ?? s.leg;

/** The approval of exactly these pairs, all sure matches of `kind`. */
export function approveInput(pairs: readonly IdentityPair[], kind: IdentityKind): TransferIdentityApproveInput {
  return { kind, pairs: pairs.map((p) => ({ transaction_id: p.leg.transaction_id, counterpart_id: p.candidate.transaction_id })) };
}

/** The approval of one card: a row the person picked is sent as their choice, under its own kind. Null when identity does not name it. */
export function approveOneInput(s: TransferSuggestion, candidate: CandidateLeg): TransferIdentityApproveInput | null {
  if (!candidate.identity) return null;
  const pairs = [{ leg: s.leg, candidate }];
  return s.confidence === 'sure' && isIdentitySuggestion(s) ? approveInput(pairs, s.identity_kind) : { ...approveInput(pairs, candidate.identity.kind), choice: true };
}

type FieldState = IdentityEvidence['fields'][ComparedField];

/** Banks hide digits, so what matched is only the digits both sides show; the weakest kind saw few of them, and says so. */
function fieldName(field: ComparedField, state: FieldState, kind: IdentityKind | null = null): string {
  if (field === 'account_number' && state === 'match') return kind === 'partial' ? t('identity.field.fewDigits') : t('identity.field.accountDigits');
  if (field === 'account_number') return t('identity.field.accountNumber');
  if (field === 'branch') return t('identity.field.branch');
  if (field === 'bank') return t('identity.field.bank');
  return t('identity.field.document');
}

const FIELD_ORDER: readonly ComparedField[] = ['account_number', 'branch', 'bank', 'document'];

export interface EvidenceView {
  key: string;
  /** Which row the bank's data was on, and the account it was compared with. */
  title: string;
  /** One line per answer that has fields. */
  lines: { state: FieldState; text: string }[];
  /** Other accounts it may be, also ones without bank details; null when there are none. */
  alsoFits: string | null;
}

export function evidenceViews({ leg, candidate }: IdentityPair): EvidenceView[] {
  return (candidate.identity?.evidence ?? []).map((e) => {
    const [read, compared] = e.transaction_id === leg.transaction_id ? [leg, candidate] : [candidate, leg];
    const names = (state: FieldState) =>
      FIELD_ORDER.filter((field) => e.fields[field] === state).map((field) => fieldName(field, state, e.kind)).join(', ');
    const [match, notSent, conflict] = [names('match'), names('not_sent'), names('conflict')];
    return {
      key: e.transaction_id,
      title: t('identity.evidence.title', { account: read.account_name, other: compared.account_name }),
      lines: [
        ...(match ? [{ state: 'match' as const, text: t('identity.evidence.match', { fields: match }) }] : []),
        ...(notSent ? [{ state: 'not_sent' as const, text: t('identity.evidence.notSent', { fields: notSent }) }] : []),
        ...(conflict ? [{ state: 'conflict' as const, text: t('identity.evidence.conflict', { fields: conflict }) }] : []),
      ],
      alsoFits: e.also_fits.length > 0 ? t('identity.evidence.alsoFits', { accounts: e.also_fits.map((a) => a.account_name).join(', ') }) : null,
    };
  });
}

/** Why the bank data speaks against a pair, one sentence group per row that was read; empty when it does not. */
export function againstLines({ leg, candidate }: IdentityPair): string[] {
  return (candidate.identity_against ?? []).map((a) => {
    const [read, other] = a.transaction_id === leg.transaction_id ? [leg, candidate] : [candidate, leg];
    const different = FIELD_ORDER.filter((field) => a.fields[field] === 'conflict').map((field) => fieldName(field, 'conflict'));
    const accounts = a.names.map((n) => n.account_name).join(', ');
    // Nothing differs: the other account's details may only be missing, so do not say that they do not fit.
    if (different.length === 0 && accounts) return t('against.mayMean', { account: read.account_name, other: other.account_name, accounts });
    return [
      t('against.not', { account: read.account_name, other: other.account_name }),
      ...(different.length > 0 ? [t('against.different', { fields: different.join(', ') })] : []),
      ...(accounts ? [t('against.names', { accounts })] : []),
    ].join(' ');
  });
}

/** Other rows named in one line; the rest are counted. */
const OTHER_ROWS_SHOWN = 3;

/** What to check before linking a pair: why the bank data speaks against it, and the other rows it offers for either side. */
export function doubtLines(pair: IdentityPair, format: (date: string) => string): string[] {
  const rows = [...new Map((pair.candidate.waits?.other_rows ?? []).map((row) => [row.transaction_id, row])).values()];
  if (rows.length === 0) return againstLines(pair);
  const names = rows.slice(0, OTHER_ROWS_SHOWN).map((row) => `${row.account_name} ${format(row.date)}`).join(', ');
  const more = rows.length - OTHER_ROWS_SHOWN;
  const text = more > 0 ? t('waits.otherRowsMore', { rows: names, count: more }) : t('waits.otherRows', { rows: names, count: rows.length });
  return [...againstLines(pair), text];
}

/** Does the bank data leave more than one account open somewhere in these suggestions, for want of an account's details? */
export const accountsLeftOpen = (list: readonly TransferSuggestion[]): boolean =>
  list.some((s) => s.confidence === 'choose' && s.candidates.some((c) => c.waits?.reason === 'names_other' || c.identity?.evidence.some((e) => e.also_fits.length > 0)));

/** "The Itau row loses its category: Rent", one line per row that has one; empty when neither has. */
export function lostCategoryLines({ leg, candidate }: IdentityPair, nameOf: (categoryId: string) => string): string[] {
  return [leg, candidate].flatMap((row) =>
    row.category_id === null ? [] : [t('identity.loses', { account: row.account_name, category: nameOf(row.category_id) })],
  );
}

/** How many rows of these pairs lose a category. */
export const lostCategoryCount = (pairs: readonly IdentityPair[]): number =>
  pairs.reduce((sum, { leg, candidate }) => sum + (leg.category_id === null ? 0 : 1) + (candidate.category_id === null ? 0 : 1), 0);

export function kindTitle(kind: IdentityGroup['kind']): string {
  if (kind === 'held') return t('identity.kind.held');
  if (kind === 'full') return t('identity.kind.full');
  return kind === 'weak' ? t('identity.kind.weak') : t('identity.kind.partial');
}

/** What the kind rests on, in one or two sentences. */
export function kindNote(kind: IdentityGroup['kind']): string {
  if (kind === 'held') return t('identity.note.held');
  if (kind === 'full') return t('identity.note.full');
  return kind === 'weak' ? t('identity.note.weak') : t('identity.note.partial');
}

/** The date of both rows: once when it is the same day, else both and how far apart. */
export function pairDates({ leg, candidate }: IdentityPair, format: (date: string) => string): string {
  if (leg.date.slice(0, 10) === candidate.date.slice(0, 10)) return format(leg.date);
  return t('identity.pairDates', { from: format(leg.date), to: format(candidate.date), count: daysBetween(leg.date, candidate.date) });
}

/** `count` is what one approval takes, `total` what there is. */
export function approveAllLabel(kind: IdentityKind, count: number, total = count): string {
  if (total > count) return t('identity.approveFirst', { count, total });
  if (kind === 'full') return t('identity.approveAll.full', { count });
  return kind === 'weak' ? t('identity.approveAll.weak', { count }) : t('identity.approveAll.partial', { count });
}

export const approveToLabel = (account: string, count: number, total = count): string =>
  total > count ? t('identity.approveFirstTo', { count, total, account }) : t('identity.approveTo', { count, account });
