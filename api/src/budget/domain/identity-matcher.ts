/**
 * Transfers matched by identity (budget-lm1z). Pure.
 *
 * The bank often says who is on the other side of a row: a document, a bank, a branch, an account number. When that is one
 * of the budget's own accounts and that account has a row with exactly the opposite amount within the window, the two rows are
 * offered as a transfer. The other matcher (transfer-matcher.ts) reads amounts and dates only and may link on its own; this
 * one only suggests, and only two rows that exist.
 *
 *  - Which account: the other party must fit it (`compareIdentity`: full, weak or partial). The app knows which one only when
 *    no other account may be meant: one that fits too, of whatever kind; one whose number cannot be told apart (a check digit
 *    left out reads as another account's number); or, unless the fit is full, one whose details are missing and so say
 *    nothing against it. Otherwise the pair is offered to choose, never as sure. Missing details are never evidence.
 *  - Which row: a pair needs one row that names the other's account, and neither may say somebody else. Several rows of one
 *    amount between the same two accounts pair in date order when only one order fits; otherwise the person chooses.
 *  - The sign of the amounts says which row is the outflow. The party's direction is not read: a refund can be money in from
 *    a `receiver`.
 *  - A card is never named: a payment to a card's bill goes to the bank, so its holder's document proves nothing.
 */
import {
  compareDocuments,
  compareIdentity,
  IDENTITY_MATCH_KINDS,
  type ComparableIdentity,
  type FieldComparison,
  type ComparedField,
  type IdentityMatchKind,
} from '@shared/domain/bank-identity';

import { alignmentOffsets, connectedComponents, daysApart, sameBank, type AccountKind, type Suggestion, type TransferPlan } from './transfer-matcher';

export type IdentityKind = Exclude<IdentityMatchKind, 'none'>;

export interface IdentityAccount {
  id: string;
  kind: AccountKind;
  /** A checking or savings account: one a person sends money to, also when nothing else is known about it. */
  deposit: boolean;
  /** The account's bank (`bankKey` of its institution label) and connection, as the account rules read them. */
  bank: string | null;
  connectionId: string | null;
  /** All null when nobody gave its details, or the person cleared them. */
  identity: ComparableIdentity;
}

type Fields = Record<ComparedField, FieldComparison>;

interface Fit {
  kind: IdentityKind;
  fields: Fields;
  /** Other accounts the same party may be: when there are any, the app does not know which one it is. */
  alsoFits: string[];
}

/** What one other party says about the budget's accounts, seen from a row of `own` (that account is never the other side). */
export interface PartyReading {
  /** The accounts it fits. */
  fits: ReadonlyMap<string, Fit>;
  /** Accounts it is not: a field conflicts, it is fully another one, or a card and the party is a person who has none of the accounts. */
  excluded: ReadonlySet<string>;
  /** Every account compared, field by field. */
  fields: ReadonlyMap<string, Fields>;
}

const NOTHING: PartyReading = { fits: new Map(), excluded: new Set(), fields: new Map() };

const strength = (kind: IdentityKind): number => IDENTITY_MATCH_KINDS.length - IDENTITY_MATCH_KINDS.indexOf(kind);
export const strongest = (kinds: readonly IdentityKind[]): IdentityKind => [...kinds].sort((a, b) => strength(b) - strength(a))[0]!;

export function readParty(party: ComparableIdentity, accounts: readonly IdentityAccount[], own: string): PartyReading {
  const compared = accounts.map((account) => ({ account, ...compareIdentity(party, account.identity) }));
  const others = compared.filter((c) => c.account.id !== own);
  // A card is never named (see above).
  const fitting = others.filter((c) => c.kind !== 'none' && c.account.kind !== 'card');
  const full = fitting.some((c) => c.kind === 'full');
  // The bank names the row's own account by its number: that says nothing about who the other side is.
  if (!full && compared.some((c) => c.account.id === own && c.kind === 'full')) return NOTHING;

  // A person none of the accounts belongs to, as far as their documents are known.
  const documents = accounts.filter((a) => a.identity.document !== null);
  const stranger = party.documentType === 'cpf' && documents.length > 0 && documents.every((a) => compareDocuments(party, a.identity).result === 'conflict');
  const conflicting = others.filter((c) => Object.values(c.fields).includes('conflict'));
  const open = others.filter((c) => c.kind === 'none' && c.account.kind !== 'card' && !conflicting.includes(c));
  // Both numbers are known but cannot be told apart.
  const undecided = open.filter((c) => party.accountNumber !== null && c.account.identity.accountNumber !== null && c.fields.accountNumber === 'not_sent');
  const bankSent = party.bankCode !== null || party.ispb !== null;
  const mayBeMeant = ({ account, fields }: (typeof open)[number]): boolean => {
    // An account the party fits is at the party's bank, when the party names one.
    const same = fitting.map((c) => sameBank(c.account, account));
    if (bankSent && same.includes(false)) return false;
    return account.deposit || same.includes(true) || Object.values(fields).includes('match');
  };
  const maybe = full ? undecided : open.filter((c) => undecided.includes(c) || mayBeMeant(c));
  const candidates = [...fitting, ...maybe].map((c) => c.account.id);

  return {
    fits: new Map(fitting.map((c) => [c.account.id, { kind: c.kind as IdentityKind, fields: c.fields, alsoFits: candidates.filter((id) => id !== c.account.id) }])),
    excluded: new Set([
      ...conflicting.filter((c) => c.account.kind === 'cash').map((c) => c.account.id),
      // A card's bill, a loan and an investment are paid to a company, so its document says little about them; another person's
      // does. Nobody pays a card's bill to a person, so a stranger rules a card out also when nothing is known about the card.
      ...others
        .filter(({ account, fields }) => (account.kind !== 'cash' && party.documentType === 'cpf' && fields.document === 'conflict') || (account.kind === 'card' && stranger))
        .map((c) => c.account.id),
      ...(full ? others.map((c) => c.account.id).filter((id) => !candidates.includes(id)) : []),
    ]),
    fields: new Map(compared.map((c) => [c.account.id, c.fields])),
  };
}

/** Does the reading say the other side is somebody else than `accountId`? Missing details never do. */
export const rulesOut = (reading: PartyReading | undefined, accountId: string): boolean => reading?.excluded.has(accountId) ?? false;

export interface IdentityRow {
  id: string;
  accountId: string;
  amount: number;
  date: string;
  /** The account the row is a transfer to while it waits for its other side: it pairs with no other account's rows. */
  waitsFor?: string | null;
  /** Undefined when the row has no other party. */
  reading: PartyReading | undefined;
}

export interface IdentityEvidence extends Fit {
  /** The row whose other party was read. */
  rowId: string;
  /** The account it was compared with: the other row's. */
  accountId: string;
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

/** The most candidates one suggestion lists, closest date first: a person cannot tell more apart. */
export const MAX_IDENTITY_CANDIDATES = 20;

const evidenceOf = (row: IdentityRow, other: IdentityRow): IdentityEvidence[] => {
  const fit = row.reading?.fits.get(other.accountId);
  return fit ? [{ ...fit, rowId: row.id, accountId: other.accountId }] : [];
};

function pairIdentity(out: IdentityRow, inn: IdentityRow): PairIdentity {
  const evidence = [...evidenceOf(out, inn), ...evidenceOf(inn, out)];
  const alone = evidence.filter((e) => e.alsoFits.length === 0);
  return { kind: strongest((alone.length > 0 ? alone : evidence).map((e) => e.kind)), evidence };
}

/** Does the reading name accounts, `accountId` not among them? It may be that one all the same: its details are missing. */
export const namesElse = (reading: PartyReading | undefined, accountId: string): boolean => (reading?.fits.size ?? 0) > 0 && !reading!.fits.has(accountId);

/** At least one of the rows can only mean the other's account. */
const oneIsSure = (a: IdentityRow, b: IdentityRow): boolean =>
  a.reading?.fits.get(b.accountId)?.alsoFits.length === 0 || b.reading?.fits.get(a.accountId)?.alsoFits.length === 0;

/** And the other row does not name somebody else. */
const certain = (a: IdentityRow, b: IdentityRow): boolean => !namesElse(a.reading, b.accountId) && !namesElse(b.reading, a.accountId) && oneIsSure(a, b);

/** Does the reading leave `accountId` open? Also when it names others, and this one's missing details are why it is not named. */
const leavesOpen = (reading: PartyReading | undefined, accountId: string): boolean =>
  !namesElse(reading, accountId) || [...reading!.fits.values()].some((fit) => fit.alsoFits.includes(accountId));

/** As `certain`, or it would be if the details of an account were not missing: enough to make another pair not the only one. */
const possible = (a: IdentityRow, b: IdentityRow): boolean => leavesOpen(a.reading, b.accountId) && leavesOpen(b.reading, a.accountId) && oneIsSure(a, b);

const byDate = (a: IdentityRow, b: IdentityRow) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** Every row with the rows of the accounts it names, or that name its account: opposite amount, at most `days` apart. */
function pairUp(rows: readonly IdentityRow[], days: number): Map<string, Set<string>> {
  // One amount can repeat hundreds of times, so rows are looked up by account and amount and only walked within the window.
  const slots = new Map<string, IdentityRow[]>();
  const slot = (accountId: string, amount: number) => `${accountId}|${amount}`;
  for (const row of [...rows].sort(byDate)) {
    const key = slot(row.accountId, row.amount);
    const list = slots.get(key);
    if (list) list.push(row);
    else slots.set(key, [row]);
  }
  const neighbours = new Map<string, Set<string>>();
  const connect = (a: string, b: string) => {
    const set = neighbours.get(a);
    if (set) set.add(b);
    else neighbours.set(a, new Set([b]));
  };
  for (const [key, list] of slots) {
    const amount = Number(key.slice(key.indexOf('|') + 1));
    const named = new Set(list.flatMap((row) => [...(row.reading?.fits.keys() ?? [])]));
    for (const accountId of named) {
      const others = slots.get(slot(accountId, -amount)) ?? [];
      let start = 0;
      for (const row of list) {
        while (start < others.length && others[start]!.date < row.date && daysApart(others[start]!.date, row.date) > days) start++;
        if (!row.reading?.fits.has(accountId)) continue;
        for (let k = start; k < others.length; k++) {
          const other = others[k]!;
          if (other.date > row.date && daysApart(other.date, row.date) > days) break;
          if (rulesOut(other.reading, row.accountId)) continue;
          if ((row.waitsFor ?? accountId) !== accountId || (other.waitsFor ?? row.accountId) !== row.accountId) continue;
          connect(row.id, other.id);
          connect(other.id, row.id);
        }
      }
    }
  }
  return neighbours;
}

/** `rows`: rows a person could link; one without a reading, or whose reading names nobody, can only be the other side. */
export function planIdentity(rows: readonly IdentityRow[], days: number): IdentitySuggestion[] {
  const byId = new Map(rows.map((row) => [row.id, row]));
  const neighbours = pairUp(rows, days);
  const suggestions: IdentitySuggestion[] = [];
  for (const component of connectedComponents(neighbours)) {
    const members = component.map((id) => byId.get(id)!).sort(byDate);
    const outs = members.filter((row) => row.amount < 0);
    const ins = members.filter((row) => row.amount > 0);
    const oneAccountEach = new Set(outs.map((r) => r.accountId)).size === 1 && new Set(ins.map((r) => r.accountId)).size === 1;
    const [short, long] = outs.length <= ins.length ? [outs, ins] : [ins, outs];
    const orders = (fits: typeof certain) => (oneAccountEach ? alignmentOffsets(short, long, (s, l) => neighbours.get(s.id)!.has(l.id) && fits(s, l)) : []);
    const offsets = orders(certain);
    const paired = new Map<string, string>();
    if (offsets.length === 1 && orders(possible).length === 1) {
      short.forEach((s, i) => {
        const l = long[i + offsets[0]!]!;
        paired.set(s.id, l.id).set(l.id, s.id);
      });
    }
    for (const out of outs) {
      const partner = paired.get(out.id);
      const candidates = (partner ? [partner] : [...neighbours.get(out.id)!].filter((id) => !paired.has(id)))
        .map((id) => byId.get(id)!)
        .map((inn) => ({ inn, apart: daysApart(inn.date, out.date) }))
        .sort((a, b) => a.apart - b.apart || byDate(a.inn, b.inn))
        .slice(0, MAX_IDENTITY_CANDIDATES)
        .map(({ inn }) => ({ id: inn.id, identity: pairIdentity(out, inn) }));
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
 *  - rows of a sure identity pair are offered nowhere else, except in a pair that would have linked on its own and is held for
 *    the person (`held`, by outflow): that one is always shown;
 *  - an outflow whose identity candidates are to choose from keeps its other candidates after them, last those the bank data
 *    speaks against;
 *  - a row offered by identity is not also a row without its other side.
 */
export function mergeSuggestions(
  byAmount: Pick<TransferPlan, 'suggestions'>,
  byIdentity: readonly IdentitySuggestion[],
  isRuledOut: (rowId: string, candidateId: string) => boolean,
  held: ReadonlyMap<string, string>,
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
    const full = named.length >= MAX_IDENTITY_CANDIDATES;
    const others =
      s.confidence === 'sure'
        ? []
        : (found?.candidateIds ?? []).filter((id) => !named.includes(id) && (held.get(s.id) === id || !(full || settled.has(id)))).sort((a, b) => Number(isRuledOut(s.id, a)) - Number(isRuledOut(s.id, b)));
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
    const candidateIds = s.candidateIds.filter((id) => !settled.has(id) || held.get(s.id) === id);
    if (candidateIds.length > 0) merged.push({ ...s, candidateIds, identity: NO_IDENTITY });
  }
  return merged;
}
