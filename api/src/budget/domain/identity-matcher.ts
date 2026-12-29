/**
 * Transfers matched by identity (budget-lm1z). Pure.
 *
 * The bank often says who is on the other side of a row: a document, a bank, a branch, an account number. When that is one
 * of the budget's own accounts and that account has a row with exactly the opposite amount within the window, the two rows are
 * offered as a transfer. The other matcher (transfer-matcher.ts) reads amounts and dates only and may link on its own; this
 * one only suggests, and only two rows that exist.
 *
 *  - Which account: the other party must fit it (`compareIdentity`: full, weak or partial). The app knows which one only when
 *    no other account may be meant: one that fits too, of whatever kind, or one whose number cannot be told apart (a check
 *    digit left out reads as another account's number). Otherwise the pair is offered to choose, never as sure.
 *  - Which row: a pair needs one row that names the other's account, and neither may say somebody else. Several rows of one
 *    amount between the same two accounts pair in date order when only one order fits; otherwise the person chooses.
 *  - The sign of the amounts says which row is the outflow. The party's direction is not read: a refund can be money in from
 *    a `receiver`.
 *  - A card is never named: a payment to a card's bill goes to the bank, so its holder's document proves nothing.
 */
import {
  compareIdentity,
  IDENTITY_MATCH_KINDS,
  type ComparableIdentity,
  type FieldComparison,
  type ComparedField,
  type IdentityMatchKind,
} from '@shared/domain/bank-identity';

import { alignmentOffsets, connectedComponents, daysApart, type AccountKind, type Suggestion, type TransferPlan } from './transfer-matcher';

export type IdentityKind = Exclude<IdentityMatchKind, 'none'>;

export interface IdentityAccount {
  id: string;
  kind: AccountKind;
  identity: ComparableIdentity;
}

interface Fit {
  kind: IdentityKind;
  fields: Record<ComparedField, FieldComparison>;
}

/** What one other party says about the budget's accounts, seen from a row of `own` (that account is never the other side). */
export interface PartyReading {
  /** The accounts it fits. */
  fits: ReadonlyMap<string, Fit>;
  /** Accounts it may be without fitting: nothing conflicts, and both numbers are known but cannot be told apart. */
  undecided: ReadonlySet<string>;
  /** Accounts it is not. */
  conflicts: ReadonlySet<string>;
}

const strength = (kind: IdentityKind): number => IDENTITY_MATCH_KINDS.length - IDENTITY_MATCH_KINDS.indexOf(kind);
export const strongest = (kinds: readonly IdentityKind[]): IdentityKind => [...kinds].sort((a, b) => strength(b) - strength(a))[0]!;

export function readParty(party: ComparableIdentity, accounts: readonly IdentityAccount[], own: string): PartyReading {
  const fits = new Map<string, Fit>();
  const undecided = new Set<string>();
  const conflicts = new Set<string>();
  let ownKind: IdentityMatchKind = 'none';
  for (const account of accounts) {
    if (account.kind === 'card') continue;
    const { kind, fields } = compareIdentity(party, account.identity);
    if (account.id === own) {
      ownKind = kind;
      continue;
    }
    if (kind !== 'none') fits.set(account.id, { kind, fields });
    // A company's document next to the person's own says little about a loan or an investment.
    else if (Object.values(fields).includes('conflict')) {
      if (account.kind === 'cash') conflicts.add(account.id);
    } else if (party.accountNumber !== null && account.identity.accountNumber !== null && fields.accountNumber === 'not_sent') {
      undecided.add(account.id);
    }
  }
  // The bank names the row's own account by its number: another account of the same person is not meant.
  if (ownKind === 'full' && ![...fits.values()].some((fit) => fit.kind === 'full')) fits.clear();
  return { fits, undecided: fits.size > 0 ? undecided : new Set(), conflicts };
}

/** Does the reading say the other side is somebody else than `accountId`? */
export function rulesOut(reading: PartyReading | undefined, accountId: string): boolean {
  if (!reading) return false;
  if (reading.conflicts.has(accountId)) return true;
  return reading.fits.size > 0 && !reading.fits.has(accountId) && !reading.undecided.has(accountId);
}

export interface IdentityRow {
  id: string;
  accountId: string;
  amount: number;
  date: string;
  /** Undefined when the row has no other party. */
  reading: PartyReading | undefined;
}

export interface IdentityEvidence extends Fit {
  /** The row whose other party was read. */
  rowId: string;
  /** The account it was compared with: the other row's. */
  accountId: string;
  /** Other accounts the same party may be. */
  alsoFits: string[];
}

export interface PairIdentity {
  kind: IdentityKind;
  /** One entry, or two when each row names the other's account. */
  evidence: IdentityEvidence[];
}

export interface IdentitySuggestion {
  /** The outflow. */
  id: string;
  /** `sure`: one account, one row. */
  confidence: 'sure' | 'choose';
  /** Inflows, closest date first, each with why. */
  candidates: { id: string; identity: PairIdentity }[];
}

function evidenceOf(row: IdentityRow, other: IdentityRow): IdentityEvidence | null {
  const fit = row.reading?.fits.get(other.accountId);
  if (!fit) return null;
  const alsoFits = [...row.reading!.fits.keys(), ...row.reading!.undecided].filter((id) => id !== other.accountId);
  return { ...fit, rowId: row.id, accountId: other.accountId, alsoFits };
}

interface Edge {
  out: IdentityRow;
  in: IdentityRow;
  identity: PairIdentity;
  /** At least one of the rows can only mean the other's account. */
  certain: boolean;
}

/** `pairs`: rows with opposite amounts, in two accounts, within the window; at least one of the two has an other party. */
export function planIdentity(pairs: readonly (readonly [IdentityRow, IdentityRow])[]): IdentitySuggestion[] {
  const edges = new Map<string, Edge>();
  for (const [a, b] of pairs) {
    const [out, inn] = a.amount < 0 ? [a, b] : [b, a];
    const key = `${out.id}|${inn.id}`;
    if (edges.has(key) || rulesOut(out.reading, inn.accountId) || rulesOut(inn.reading, out.accountId)) continue;
    const evidence = [evidenceOf(out, inn), evidenceOf(inn, out)].filter((e) => e !== null);
    if (evidence.length === 0) continue;
    const alone = evidence.filter((e) => e.alsoFits.length === 0);
    const kind = strongest((alone.length > 0 ? alone : evidence).map((e) => e.kind));
    edges.set(key, { out, in: inn, identity: { kind, evidence }, certain: alone.length > 0 });
  }

  const rows = new Map<string, IdentityRow>();
  const neighbours = new Map<string, Set<string>>();
  for (const { out, in: inn } of edges.values()) {
    for (const [row, other] of [
      [out, inn],
      [inn, out],
    ] as const) {
      rows.set(row.id, row);
      neighbours.set(row.id, (neighbours.get(row.id) ?? new Set()).add(other.id));
    }
  }
  const byDate = (a: IdentityRow, b: IdentityRow) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id);

  const suggestions: IdentitySuggestion[] = [];
  for (const component of connectedComponents(neighbours)) {
    const members = component.map((id) => rows.get(id)!).sort(byDate);
    const outs = members.filter((row) => row.amount < 0);
    const ins = members.filter((row) => row.amount > 0);
    const edge = (out: IdentityRow, inn: IdentityRow) => edges.get(`${out.id}|${inn.id}`);
    const oneAccountEach = new Set(outs.map((r) => r.accountId)).size === 1 && new Set(ins.map((r) => r.accountId)).size === 1;
    const [short, long] = outs.length <= ins.length ? [outs, ins] : [ins, outs];
    const fits = (s: IdentityRow, l: IdentityRow) => (s.amount < 0 ? edge(s, l) : edge(l, s))?.certain === true;
    const offsets = oneAccountEach ? alignmentOffsets(short, long, fits) : [];
    const paired = new Map<string, string>();
    if (offsets.length === 1) {
      short.forEach((s, i) => {
        const l = long[i + offsets[0]!]!;
        paired.set(s.id, l.id).set(l.id, s.id);
      });
    }
    for (const out of outs) {
      const partner = paired.get(out.id);
      const candidates = ins
        .filter((inn) => (partner ? inn.id === partner : !paired.has(inn.id) && edge(out, inn)))
        .sort((a, b) => daysApart(a.date, out.date) - daysApart(b.date, out.date) || byDate(a, b))
        .map((inn) => ({ id: inn.id, identity: edge(out, inn)!.identity }));
      if (candidates.length > 0) suggestions.push({ id: out.id, confidence: partner ? 'sure' : 'choose', candidates });
    }
  }
  return suggestions;
}

/** A suggestion of either matcher; `identity` says why for each candidate identity names. */
export interface MergedSuggestion extends Suggestion {
  identity: ReadonlyMap<string, PairIdentity>;
}

const NO_IDENTITY: ReadonlyMap<string, PairIdentity> = new Map();

/**
 * One list out of the two, no pair and no lone row twice. Identity says more than an amount, so it wins:
 *  - a pair both found is one entry, with the evidence on it;
 *  - rows of a sure identity pair are offered nowhere else;
 *  - an outflow whose identity candidates are to choose from keeps its other candidates, those its bank data does not rule
 *    out, after them;
 *  - a row offered by identity is not also a row without its other side.
 */
export function mergeSuggestions(
  byAmount: Pick<TransferPlan, 'suggestions'>,
  byIdentity: readonly IdentitySuggestion[],
  isRuledOut: (rowId: string, candidateId: string) => boolean,
): MergedSuggestion[] {
  const settled = new Set<string>();
  const offered = new Set<string>();
  for (const s of byIdentity) {
    for (const id of [s.id, ...s.candidates.map((c) => c.id)]) (s.confidence === 'sure' ? settled : offered).add(id);
  }
  const amountOf = new Map(byAmount.suggestions.map((s) => [s.id, s]));
  const identityIds = new Set(byIdentity.map((s) => s.id));

  const merged = byIdentity.map((s): MergedSuggestion => {
    const found = amountOf.get(s.id);
    const named = s.candidates.map((c) => c.id);
    const samePair = s.confidence === 'sure' && found?.candidateIds.length === 1 && found.candidateIds[0] === named[0];
    const others =
      s.confidence === 'sure' ? [] : (found?.candidateIds ?? []).filter((id) => !named.includes(id) && !settled.has(id) && !isRuledOut(s.id, id));
    return {
      id: s.id,
      confidence: s.confidence,
      basis: samePair && found.basis !== 'refused' ? found.basis : 'identity',
      candidateIds: [...named, ...others],
      ...(found?.violations ? { violations: found.violations } : {}),
      identity: new Map(s.candidates.map((c) => [c.id, c.identity])),
    };
  });
  for (const s of byAmount.suggestions) {
    if (identityIds.has(s.id) || settled.has(s.id)) continue;
    if (s.candidateIds.length === 0) {
      if (!offered.has(s.id)) merged.push({ ...s, identity: NO_IDENTITY });
      continue;
    }
    const candidateIds = s.candidateIds.filter((id) => !settled.has(id));
    if (candidateIds.length > 0) merged.push({ ...s, candidateIds, identity: NO_IDENTITY });
  }
  return merged;
}
