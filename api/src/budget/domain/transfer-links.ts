/**
 * Transfers between own accounts (server side, budget-mit6): load the budget's
 * candidate rows, run the pure matcher (transfer-matcher.ts) and write links.
 *
 * `linkTransfers` runs at the end of every connections sync and every `/bulk`
 * import for the budget (it replaced the card-payment-only pairing). It is
 * idempotent and only reads unlinked, uncategorized rows (bucketed by amount),
 * so it is also the backfill over the whole history.
 *
 * Pairs matched by identity (identity-matcher.ts) are computed in the same
 * pass, on every read, and only shown. So a changed account identity, a new
 * other party and a row that arrives in the other account are all looked back
 * over by the next read: nothing is stored, and nothing has to be triggered.
 *
 * A link rewrites both legs exactly as app-made transfers do: the peer
 * account's `Transfer : <name>` payee, no category, pointers to each other.
 * What it replaced (payee, category, the sync shadow's `blocked` flag) is kept
 * in `transfer_links`, so unlinking (Undo) restores it. The bank text stays in
 * `import_payee_name*`; the shadows are blocked so later syncs leave the linked
 * rows frozen. Amounts, dates, cleared state, approval and import ids are not
 * touched.
 */
import type { PoolClient } from 'pg';

import { pool, type Queryable } from '../../core/db';
import { HttpError } from '../../core/validate';
import type { BankRecord } from '@shared/contracts/budget/bank-record';
import { isOwnDocument } from '@shared/domain/counterparty';
import { NO_BANK_FIELDS, type BankFields } from '@shared/domain/field-rule';
import type { PayeeAnswer } from '@shared/domain/payees';
import { blockImportShadows, listImportHints, setImportShadowsBlocked, type ImportHint } from '../../connections';
import * as store from '../store/transfers';
import { getPayeeAnswer, listPayeeAnswers, writePayeeAnswer } from '../store/payees';
import { bankKey } from './bank-key';
import { payeesWithCounterparties } from './payee-counterparties';
import { applyMergesToRows } from './payee-merge';
import { lockLiveTransactionsForAnswer } from '../store/transactions';
import { listOwnDocuments } from '../store/account-identity';
import { listBankFields, listBankRecords } from '../store/bank-fields';
import { listBankTexts } from '../store/rename-apply';
import { applyBalanceDeltas, loadRenameRules, matchingRule, type BalanceDelta, type RenameRules } from './transactions';
import { namedByBank, readBankNamed, readIdentityRows, readParties, type BankNamed, type IdentityAccounts } from './identity-read';
import { deleteMirror, ensureTransferPayee, insertMirror } from './transfers';
import {
  mergeSuggestions,
  namesElse,
  planIdentity,
  rulesOut,
  strongest,
  type IdentityKind,
  type IdentitySuggestion,
  type MergedSuggestion,
  type PairIdentity,
  type PartyReading,
} from './identity-matcher';
import {
  daysApart,
  evidenceLabel,
  linkableCandidateIds,
  matcherMark,
  pairViolation,
  planTransfers,
  readView,
  summarizeRows,
  type MatchRow,
  type PairViolation,
  type PendingTransfer,
  type PlannedLink,
  type RowSuggestion,
  type TransferPlan,
  type TransferRule,
} from './transfer-matcher';

const todayIso = (): string => new Date().toISOString().slice(0, 10);

/** The rows, and what the bank data says about them. */
interface BankData {
  byId: Map<string, store.TransferCandidateSql>;
  /** Accounts with an identity, and what each looked-at row's other party says about them. */
  accounts: IdentityAccounts;
  readings: Map<string, PartyReading>;
  identity: IdentitySuggestion[];
}

interface Context extends BankData {
  hints: Map<string, ImportHint>;
  /** By amount and date: the only part that links on its own. */
  plan: TransferPlan;
  /** What `plan` was made from. */
  matchRows: MatchRow[];
  rules: Map<string, TransferRule>;
  today: string;
  /** The plan's links the app makes on its own, and those it holds for the person, by outflow. */
  alone: PlannedLink[];
  held: Map<string, HeldLink>;
  /** `identity` before the held links open its sure pairs (`openHeld`), and what holds a link: neither depends on the plan. */
  offered: IdentitySuggestion[];
  waitsFor: (link: PlannedLink) => HeldReason | null;
}

/** Why a link is held (contract `transferSuggestionSchema`). */
type HeldReason = 'contradicts' | 'names_other' | 'in_doubt' | 'other_rows';

interface HeldLink {
  inflowId: string;
  reason: HeldReason;
  /** `other_rows`: those the bank data offers for either row instead. */
  otherRows: string[];
}

/** The sync shadow's transfer hints, already folded into the candidate row. */
function hintOf(r: store.TransferCandidateSql): ImportHint | undefined {
  if (!r.hint_present) return undefined;
  return {
    category: r.hint_category,
    operationType: r.hint_operation_type,
    bankTime: r.hint_bank_time,
    blocked: r.hint_blocked,
  };
}

function toMatchRow(r: store.TransferCandidateSql, hint: ImportHint | undefined, reading: PartyReading | undefined): MatchRow {
  return {
    id: r.id,
    budgetId: r.budget_id,
    accountId: r.account_id,
    accountKind: r.kind,
    checking: r.checking,
    onBudget: r.on_budget,
    amount: Number(r.amount),
    date: r.date,
    bankTime: hint?.bankTime ?? null,
    categoryId: r.category_id,
    splitCount: Number(r.split_count),
    transferAccountId: r.transfer_account_id,
    transferTransactionId: r.transfer_transaction_id,
    // The payee and the freeze of a transfer that waits come from the link it had: they are no edit.
    untouched: r.transfer_account_id === null ? r.untouched_ledger && !hint?.blocked : r.imported,
    payeeId: r.payee_id,
    hint: hint ? { category: hint.category, operationType: hint.operationType } : null,
    mark: matcherMark(r.mark),
    bank: bankKey(r.institution),
    connectionId: r.connection_id,
    hintAccountId: r.hint_account_id,
    hintOverruled: r.transfer_account_id === null && r.hint_account_id !== null && rulesOut(reading, r.hint_account_id),
  };
}

const sideOf = (r: store.TransferCandidateSql) => ({ accountKind: r.kind, checking: r.checking, bank: bankKey(r.institution), connectionId: r.connection_id });

/** Transfer answers of the payees these candidate rows carry (folded into the row). */
function rulesOfRows(rows: readonly store.TransferCandidateSql[]): Map<string, TransferRule> {
  const rules = new Map<string, TransferRule>();
  for (const r of rows) {
    if (r.payee_has_rule && r.payee_id) rules.set(r.payee_id, { accountId: r.payee_rule_account_id });
  }
  return rules;
}

const inFlightContexts = new Map<string, Promise<Context>>();
/** Reads of one page load arrive together; anything later computes its own pass. */
const JOIN_WITHIN_MS = 300;

/**
 * Share one in-flight run per key: overlapping callers get the same promise,
 * and the entry is removed the moment it settles (success or failure), so
 * nothing is cached and a failed run is retried by the next caller.
 *
 * `joinWithinMs` bounds how old a run may be to be joined: a caller arriving
 * later starts its own, so a read issued right after a write never gets a
 * result computed before that write (a page's reads arrive within a few ms).
 */
const startedAt = new WeakMap<Promise<unknown>, number>();

export function shareInFlight<T>(
  map: Map<string, Promise<T>>,
  key: string,
  run: () => Promise<T>,
  joinWithinMs: number = Number.POSITIVE_INFINITY,
): Promise<T> {
  const existing = map.get(key);
  if (existing && Date.now() - (startedAt.get(existing) ?? 0) <= joinWithinMs) return existing;
  const promise = run();
  startedAt.set(promise, Date.now());
  map.set(key, promise);
  void promise
    .finally(() => {
      if (map.get(key) === promise) map.delete(key);
    })
    .catch(() => undefined);
  return promise;
}

async function computeContext(db: Queryable, budgetId: string, today: string): Promise<Context> {
  // Every read of the register waits for this: side by side on the pool, one after the other on a transaction's client.
  const reading = db === pool ? readIdentityRows(db, budgetId) : null;
  const [candidates, { accounts, rows: identityRows }] = reading
    ? await Promise.all([store.listTransferCandidates(db, budgetId), reading])
    : [await store.listTransferCandidates(db, budgetId), await readIdentityRows(db, budgetId)];
  // An account created or deleted between these reads is in only one of them: its rows are left out until the next load.
  const rows = candidates.filter((r) => accounts.has(r.account_id));
  const readings = await readParties(db, budgetId, accounts, new Map(rows.map((r) => [r.id, r.account_id])));
  for (const row of identityRows) readings.set(row.id, row.reading!);
  const identity = planIdentity(identityRows, store.TRANSFER_PAIR_DAYS);

  const byId = new Map(rows.map((r) => [r.id, r]));
  // Rows with a category, or further apart than the amount matcher looks.
  const missing = new Set(identity.flatMap((s) => [s.id, ...s.candidates.map((c) => c.id)]).filter((id) => !byId.has(id)));
  for (const r of await store.getTransferRows(db, budgetId, [...missing])) if (accounts.has(r.account_id)) byId.set(r.id, r);
  const hints = new Map<string, ImportHint>();
  for (const row of byId.values()) {
    const hint = hintOf(row);
    if (hint) hints.set(row.id, hint);
  }
  const matchRows = rows.map((r) => toMatchRow(r, hints.get(r.id), readings.get(r.id)));
  const rules = rulesOfRows(rows);
  // A row deleted between two of these reads is in neither list.
  const present = identity.filter((s) => [s.id, ...s.candidates.map((c) => c.id)].every((id) => byId.has(id)));
  const bank: BankData = { byId, accounts, readings, identity: present };
  const waitsFor = whyLinkWaits(bank);
  const plan = planTransfers(matchRows, rules, today, (link) => waitsFor(link) !== null);
  const links = splitLinks(plan, present, waitsFor);
  return { ...bank, hints, plan, matchRows, rules, today, ...links, identity: openHeld(present, links.held), offered: present, waitsFor };
}

/**
 * A sure identity pair is to choose when the app holds another pair of the same outflow, or one of the same inflow that the
 * bank data does not speak against: which of the two is right is the person's to say, and no bulk approval may say it.
 */
function openHeld(suggestions: readonly IdentitySuggestion[], held: ReadonlyMap<string, HeldLink>): IdentitySuggestion[] {
  const rivalOf = new Map([...held].filter(([, h]) => h.reason === 'in_doubt' || h.reason === 'other_rows').map(([id, h]) => [h.inflowId, id]));
  return suggestions.map((s) => {
    const inflowId = s.candidates[0]!.id;
    const rival = (held.get(s.id)?.inflowId ?? inflowId) !== inflowId || (rivalOf.get(inflowId) ?? s.id) !== s.id;
    return s.confidence === 'sure' && rival ? { ...s, confidence: 'choose' } : s;
  });
}

/** One entry per row of a pair whose other party `speaks` against the other row's account. */
const objections = (ctx: BankData, a: string, b: string, speaks: (reading: PartyReading, accountId: string) => boolean) =>
  [
    [a, b],
    [b, a],
  ].flatMap(([row, other]) => {
    const reading = ctx.readings.get(row);
    const accountId = ctx.byId.get(other)!.account_id;
    if (!reading || !speaks(reading, accountId)) return [];
    return [
      {
        transaction_id: row,
        account_id: accountId,
        fields: fieldsView(reading.fields.get(accountId)!),
        names: [...reading.fits.keys()].map((id) => ({ account_id: id, account_name: ctx.accounts.get(id)!.name })),
      },
    ];
  });

/** What the bank says against a pair: a row's other party rules the other row's account out. */
const against = (ctx: BankData, a: string, b: string) => objections(ctx, a, b, rulesOut);

/** Also a row whose other party names only other accounts, though this one's details are missing. */
const againstOrElsewhere = (ctx: BankData, a: string, b: string) =>
  objections(ctx, a, b, (reading, accountId) => rulesOut(reading, accountId) || namesElse(reading, accountId));

/** Offered by amount and date alone, as the one match, and the bank data speaks against it: the person decides. */
const isDoubtedPair = (ctx: Context, s: MergedSuggestion): boolean =>
  s.identity.size === 0 && s.candidateIds.length === 1 && againstOrElsewhere(ctx, s.id, s.candidateIds[0]!).length > 0;

/** Both matchers' suggestions as one list (see `mergeSuggestions`). */
function mergedSuggestions(ctx: Context): MergedSuggestion[] {
  const held = new Map([...ctx.held].map(([id, h]) => [id, h.inflowId]));
  return mergeSuggestions(readView(ctx.plan), ctx.identity, (row, candidate) => against(ctx, row, candidate).length > 0, held).map((s) =>
    s.confidence === 'sure' && s.basis !== 'refused' && s.identity.size === 0 && (held.has(s.id) || isDoubtedPair(ctx, s))
      ? { ...s, confidence: 'choose' }
      : s,
  );
}

/** Candidates that are a real match: every one identity names, else those no account rule refuses. */
const realCandidates = (s: MergedSuggestion): string[] => [...new Set([...s.identity.keys(), ...linkableCandidateIds(s)])];

/**
 * The rows that wait for an answer about a transfer. A row that has a category does not wait: identity offers it in the
 * review list, and the register and the queue leave it alone. Nor does one that is a transfer already: its other side asks.
 */
function waitingView(ctx: Context): { suggestions: MergedSuggestion[]; rows: Map<string, RowSuggestion>; pending: Map<string, PendingTransfer> } {
  const suggestions = mergedSuggestions(ctx);
  const rows = summarizeRows(suggestions);
  for (const id of [...rows.keys()]) if (ctx.byId.get(id)!.category_id !== null || ctx.byId.get(id)!.transfer_account_id !== null) rows.delete(id);
  const pending = new Map([...ctx.plan.pending].filter(([id]) => !rows.has(id)));
  return { suggestions, rows, pending };
}

interface IdentityPartner {
  /** The one other row it could be paired with; null when there are several, or the other row names somebody else. */
  partner: string | null;
  /** The accounts that could be meant instead, though they have no row to offer (e.g. without details). Empty when sure. */
  alsoFits: string[];
}

/** Each row identity offers. */
function identityPartners(ctx: BankData): Map<string, IdentityPartner> {
  const wantedBy = new Map<string, number>();
  for (const s of ctx.identity) for (const c of s.candidates) wantedBy.set(c.id, (wantedBy.get(c.id) ?? 0) + 1);
  const elsewhere = (row: string, other: string) => namesElse(ctx.readings.get(row), ctx.byId.get(other)!.account_id);
  const partners = new Map<string, IdentityPartner>();
  for (const { id, confidence, candidates } of ctx.identity) {
    const [only] = candidates;
    const alsoFits = confidence === 'sure' ? [] : [...new Set(only!.identity.evidence.flatMap((e) => e.alsoFits))];
    const alone = candidates.length === 1 && wantedBy.get(only!.id) === 1;
    const lone = confidence === 'sure' || (alone && alsoFits.length > 0 && !elsewhere(id, only!.id) && !elsewhere(only!.id, id));
    partners.set(id, { partner: lone ? only!.id : null, alsoFits });
    for (const c of candidates) partners.set(c.id, { partner: lone ? id : null, alsoFits });
  }
  return partners;
}

/** What identity offers a row, if anything. */
type PartnerOf = (id: string) => IdentityPartner | undefined;
const lookup =
  (partners: ReadonlyMap<string, IdentityPartner>): PartnerOf =>
  (id) =>
    partners.get(id);

/**
 * May a payee's transfer answer link this pair, when the person gives it? It is their own approval, so identity only stops it
 * when it says something else: another pair for either row, several rows to choose from, or that the bank data speaks against the pair.
 */
function answerMayLink(ctx: BankData, partnerOf: PartnerOf = lookup(identityPartners(ctx))): (a: string, b: string) => boolean {
  const agrees = (id: string, other: string) => {
    const offered = partnerOf(id);
    return !offered || offered.partner === other;
  };
  return (a, b) => agrees(a, b) && agrees(b, a) && against(ctx, a, b).length === 0;
}

/**
 * Why the app may not link this pair with nobody looking (the owner's rule: "wait for me"); null when it may. It is held when
 * the bank data on either row speaks against it or names only other accounts, or when another account may be meant. Which of
 * several rows of the same two accounts it is does not matter: amount and date decide that, as they do for rows whose bank data
 * names no account.
 */
function whyHeld(ctx: BankData): (a: string, b: string) => HeldReason | null {
  const accountOf = (id: string) => ctx.byId.get(id)!.account_id;
  /** The accounts of the rows identity offers for a row. */
  const offered = new Map<string, Set<string>>();
  const offer = (id: string, other: string) => offered.set(id, (offered.get(id) ?? new Set()).add(accountOf(other)));
  for (const s of ctx.identity) {
    for (const c of s.candidates) {
      offer(s.id, c.id);
      offer(c.id, s.id);
    }
  }
  const onlyIn = (id: string, accountId: string) => [...(offered.get(id) ?? [])].every((offeredId) => offeredId === accountId);
  const fitOf = (row: string, other: string) => ctx.readings.get(row)?.fits.get(accountOf(other));
  return (a, b) => {
    if (against(ctx, a, b).length > 0) return 'contradicts';
    if (againstOrElsewhere(ctx, a, b).length > 0) return 'names_other';
    const fits = [fitOf(a, b), fitOf(b, a)];
    if (fits.every((fit) => fit === undefined)) return null;
    const [saysB, saysA] = fits.map((fit) => fit?.alsoFits.length === 0);
    // A row that cannot tell its other account may be the other side of any row that names it.
    if (!saysB && !saysA) return 'in_doubt';
    return (saysB || onlyIn(a, accountOf(b))) && (saysA || onlyIn(b, accountOf(a))) ? null : 'other_rows';
  };
}

/** Why one of the matcher's links waits. One only a payee's standing answer makes also needs what the answer does (`answerMayLink`). */
function whyLinkWaits(ctx: BankData): (link: PlannedLink) => HeldReason | null {
  const why = whyHeld(ctx);
  const byAnswer = answerMayLink(ctx);
  return ({ outflowId, inflowId, answerOnly }) => why(outflowId, inflowId) ?? (answerOnly && !byAnswer(outflowId, inflowId) ? 'other_rows' : null);
}

/** The matcher's links: made or held. */
function splitLinks(plan: TransferPlan, identity: readonly IdentitySuggestion[], waitsFor: (link: PlannedLink) => HeldReason | null): Pick<Context, 'alone' | 'held'> {
  const alone: PlannedLink[] = [];
  const held = new Map<string, HeldLink>();
  for (const link of plan.links) {
    const reason = waitsFor(link);
    if (reason === null) alone.push(link);
    else held.set(link.outflowId, { inflowId: link.inflowId, reason, otherRows: [] });
  }
  const heldBy = new Map([...held].map(([id, h]) => [h.inflowId, id]));
  for (const s of identity) {
    const own = held.get(s.id);
    for (const { id } of s.candidates) {
      if (own?.reason === 'other_rows' && id !== own.inflowId) own.otherRows.push(id);
      const theirs = held.get(heldBy.get(id) ?? '');
      if (theirs?.reason === 'other_rows' && theirs !== own) theirs.otherRows.push(s.id);
    }
  }
  return { alone, held };
}

/** The pairs a payee's transfer answer takes by amount and date, both directions, before identity is asked. */
function answerPairsOf(plan: TransferPlan): Map<string, string> {
  const pairs = new Map<string, string>();
  for (const s of readView(plan).suggestions) {
    if (s.confidence !== 'sure' || s.held) continue;
    const candidates = linkableCandidateIds(s);
    if (candidates.length !== 1) continue;
    pairs.set(s.id, candidates[0]);
    pairs.set(candidates[0], s.id);
  }
  return pairs;
}

/** What the bank data says about a payee's transfer answer for a row (contract `transferPayeeRowSchema`). */
interface BankDataVerdict {
  bank_data: 'confirms' | 'in_doubt' | 'other_pair' | 'choose' | 'contradicts' | 'offered' | null;
  also_fits: { account_id: string; account_name: string }[];
  identity_against?: ReturnType<typeof against>;
}

/** `other`: the row the answer takes for `id`, if any; `candidates`: the rows `id` could be paired with. */
function bankVerdict(ctx: Context, partnerOf: PartnerOf, id: string, other: string | undefined, candidates: readonly string[]): BankDataVerdict {
  const says = (bank_data: BankDataVerdict['bank_data']): BankDataVerdict => ({ bank_data, also_fits: [] });
  const own = partnerOf(id);
  if (own) {
    if (own.partner === null) return says('choose');
    if (other === undefined) return says(own.alsoFits.length === 0 ? 'offered' : 'choose');
    if (own.partner !== other) return says('other_pair');
    if (own.alsoFits.length === 0) return says('confirms');
    return { bank_data: 'in_doubt', also_fits: own.alsoFits.map((a) => ({ account_id: a, account_name: ctx.accounts.get(a)!.name })) };
  }
  // Identity offers that row, and not with this one.
  if (other !== undefined && partnerOf(other)) return says('other_pair');
  const taken = other === undefined ? null : against(ctx, id, other);
  if (taken?.length === 0) {
    // The answer links it all the same, so the card warns as the list does.
    const elsewhere = againstOrElsewhere(ctx, id, other!);
    if (elsewhere.length === 0) return says(null);
    const named = new Map(elsewhere.flatMap((e) => e.names).map((n) => [n.account_id, n]));
    return { bank_data: 'in_doubt', also_fits: [...named.values()], identity_against: elsewhere };
  }
  // The pairs the suggestions list shows for this row come first, so both places give the same reason.
  const listed = candidates.map((c) => against(ctx, id, c));
  const reasons = listed.length > 0 && listed.every((entries) => entries.length > 0) ? listed.flat() : (taken ?? []);
  return reasons.length > 0 ? { bank_data: 'contradicts', also_fits: [], identity_against: reasons } : says(null);
}

/** The pairs a payee's transfer answer takes, and the bank data as it is judged by then. */
interface AnswerView {
  pairs: Map<string, string>;
  /** `answerMayLink`. */
  mayLink: (a: string, b: string) => boolean;
  partnerOf: PartnerOf;
}

/**
 * What a transfer answer would take for each payee (`answerPairsOf`), for its card. A payee without an answer is planned as if it
 * had one, because the answer also takes the closest of several rows. That can end or start a held link, which decides whether an
 * identity pair is sure (`openHeld`), so the pairs are judged by that plan too, as the answer does. Rows of other amounts never
 * matter, so only what identity offers for the payee's amounts is judged again; the rest is as it is `now` (budget-2ujb).
 */
function answerPreview(ctx: Context, now: PartnerOf): (payeeId: string) => AnswerView {
  const view = (plan: TransferPlan, partnerOf: PartnerOf): AnswerView => ({ pairs: answerPairsOf(plan), mayLink: answerMayLink(ctx, partnerOf), partnerOf });
  const answered = view(ctx.plan, now);
  const offeredOf = new Map<number, IdentitySuggestion[]>();
  for (const s of ctx.offered) {
    const amount = Math.abs(Number(ctx.byId.get(s.id)!.amount));
    const list = offeredOf.get(amount);
    if (list) list.push(s);
    else offeredOf.set(amount, [s]);
  }
  const byAmount = new Map<number, MatchRow[]>();
  for (const r of ctx.matchRows) {
    const bucket = byAmount.get(Math.abs(r.amount));
    if (bucket) bucket.push(r);
    else byAmount.set(Math.abs(r.amount), [r]);
  }
  const amountsOf = new Map<string, Set<number>>();
  for (const r of ctx.matchRows) {
    if (r.payeeId === null || ctx.rules.has(r.payeeId)) continue;
    const amounts = amountsOf.get(r.payeeId) ?? new Set<number>();
    amountsOf.set(r.payeeId, amounts.add(Math.abs(r.amount)));
  }
  return (payeeId) => {
    const amounts = amountsOf.get(payeeId);
    if (ctx.rules.has(payeeId) || !amounts) return answered;
    const rows = [...amounts].flatMap((amount) => byAmount.get(amount)!);
    const plan = planTransfers(rows, new Map([...ctx.rules, [payeeId, { accountId: null }]]), ctx.today, (link) => ctx.waitsFor(link) !== null);
    const offered = [...amounts].flatMap((amount) => offeredOf.get(amount) ?? []);
    const judged = identityPartners({ ...ctx, identity: openHeld(offered, splitLinks(plan, [], ctx.waitsFor).held) });
    return view(plan, (id) => judged.get(id) ?? now(id));
  };
}

/**
 * A row of a payee whose answer takes it: the other side, whether the answer links them, and what its verdict is read from: the
 * bank data as judged by then, or as now for a pair that is not linked either way.
 */
interface AnswerTake {
  other: string;
  links: boolean;
  partnerOf: PartnerOf;
}

/** What each payee's transfer answer would take, by the same checks as the answer (`fillWithTransfers`). */
async function answerTakes(db: Queryable, budgetId: string, ctx: Context, payeeIds: readonly string[], payeeOf: (id: string) => string | null): Promise<Map<string, AnswerTake>> {
  const { answerableTransferRows } = await import('../store/category-rules');
  const now = lookup(identityPartners(ctx));
  const previewOf = answerPreview(ctx, now);
  const mayLinkNow = answerMayLink(ctx, now);
  const previews = payeeIds.map((payeeId) => [payeeId, previewOf(payeeId)] as const);
  const { askable, refused } = await answerableTransferRows(db, budgetId, [...new Set(previews.flatMap(([, { pairs }]) => [...pairs.keys()]))]);
  const taken = new Map<string, AnswerTake>();
  for (const [payeeId, { pairs, mayLink, partnerOf }] of previews) {
    const mine = (id: string) => payeeOf(id) === payeeId;
    for (const [id, other] of pairs) {
      // One leg of the payee that waits is enough; the pair is linked whole.
      if (!mine(id) || refused.has(id) || refused.has(other) || !(askable.has(id) || (mine(other) && askable.has(other)))) continue;
      const links = mayLink(id, other);
      taken.set(id, { other, links, partnerOf: links || mayLinkNow(id, other) ? partnerOf : now });
    }
  }
  return taken;
}

/**
 * The pairs "Transfer" on one card may link (budget-5bjy): what the answer of each row's payee would take, for these rows only. A
 * pair the bank data leaves in doubt is not one: the person decides it where both sides are shown.
 */
export async function cardPairs(db: Queryable, budgetId: string, rowIds: readonly string[], today: string = todayIso()): Promise<Map<string, string>> {
  const ctx = await loadContext(db, budgetId, today);
  const payeeOf = (id: string) => ctx.byId.get(id)?.payee_id ?? null;
  const payeeIds = [...new Set(rowIds.flatMap((id) => payeeOf(id) ?? []))];
  const taken = await answerTakes(db, budgetId, ctx, payeeIds, payeeOf);
  return new Map(
    rowIds.flatMap((id) => {
      const take = taken.get(id);
      return take?.links && bankVerdict(ctx, take.partnerOf, id, take.other, []).bank_data !== 'in_doubt' ? [[id, take.other] as const] : [];
    }),
  );
}

async function loadContext(db: Queryable, budgetId: string, today: string): Promise<Context> {
  // Only the shared pool coalesces. A transaction client must see its own
  // uncommitted writes, so it always computes fresh.
  if (db !== pool) return computeContext(db, budgetId, today);
  return shareInFlight(inFlightContexts, `${budgetId}:${today}`, () => computeContext(db, budgetId, today), JOIN_WITHIN_MS);
}

interface LegFacts {
  id: string;
  account_id: string;
  account_name: string;
  payee_id: string | null;
  category_id: string | null;
  hint_account_id: string | null;
  transfer_account_id: string | null;
}

/** Link two existing rows as one transfer (see module doc). */
async function linkLegs(
  client: PoolClient,
  budgetId: string,
  out: LegFacts,
  inn: LegFacts,
  method: 'auto' | 'rule' | 'user',
  blocked: (id: string) => boolean | null,
): Promise<void> {
  const outPayee = await ensureTransferPayee(client, budgetId, inn.account_id, inn.account_name);
  const inPayee = await ensureTransferPayee(client, budgetId, out.account_id, out.account_name);
  await store.writeTransferLeg(client, out.id, inn.account_id, inn.id, outPayee);
  await store.writeTransferLeg(client, inn.id, out.account_id, out.id, inPayee);
  for (const [leg, peer] of [
    [out, inn],
    [inn, out],
  ] as const) {
    await store.insertTransferLink(client, budgetId, {
      transaction_id: leg.id,
      peer_transaction_id: peer.id,
      method,
      prev_payee_id: leg.payee_id,
      prev_category_id: leg.category_id,
      prev_blocked: blocked(leg.id),
      prev_hint_account_id: leg.hint_account_id,
      prev_transfer_account_id: leg.transfer_account_id,
      created_mirror: false,
    });
  }
  await blockImportShadows(client, [out.id, inn.id]);
  await store.setTransferMarks(client, budgetId, [out.id, inn.id], null);
  await store.clearTransferHints(client, budgetId, [out.id, inn.id]);
}

/**
 * Link every pair the matcher is sure of (auto-link rules and payee rules) and
 * return how many pairs were linked. Nobody looks at these, so a pair the bank
 * data puts in doubt stays a suggestion (`splitLinks`).
 * Only free rows are read: a link made before is never undone here. A pair a
 * person changed since it was read is skipped; the next run judges it again.
 * Call inside the caller's transaction.
 */
export async function linkTransfers(
  client: PoolClient,
  budgetId: string,
  today: string = todayIso(),
): Promise<number> {
  const ctx = await loadContext(client, budgetId, today);
  const { byId, hints } = ctx;
  const blocked = (id: string) => hints.get(id)?.blocked ?? null;
  let linked = 0;
  for (const link of ctx.alone) {
    const pair = [byId.get(link.outflowId)!, byId.get(link.inflowId)!] as const;
    if (!(await lockUnchanged(client, budgetId, pair))) continue;
    await linkLegs(client, budgetId, ...pair, link.method, blocked);
    linked += 1;
  }
  return linked;
}

/** Lock the rows (in id order) and read them again: is each still a free row with what the match was made from? */
async function lockUnchanged(client: PoolClient, budgetId: string, rows: readonly store.TransferCandidateSql[]): Promise<boolean> {
  const ids = rows.map((r) => r.id);
  await lockLiveTransactionsForAnswer(client, budgetId, ids);
  const now = new Map((await store.getTransferCandidatesByIds(client, budgetId, ids)).map((r) => [r.id, r]));
  return rows.every((was) => {
    const is = now.get(was.id);
    return is !== undefined && (['account_id', 'amount', 'date', 'payee_id', 'split_count', 'mark', 'transfer_account_id'] as const).every((field) => is[field] === was[field]);
  });
}

/** What the register list needs per row: suggestion summary, pending state, who linked it. */
export interface TransferOverview {
  rows: Map<string, RowSuggestion>;
  pending: Map<string, PendingTransfer>;
  methods: Map<string, 'auto' | 'rule' | 'user'>;
  /** Rows with at least one linkable (not refused) candidate on either leg. */
  linkable: Set<string>;
  /**
   * Pairs a payee's transfer answer links when a person gives it (both
   * directions): sure, single-candidate suggestions that neither the account
   * rules refuse nor a `manual` mark holds back nor identity disagrees with.
   */
  answerPairs: Map<string, string>;
}

export async function transferOverview(db: Queryable, budgetId: string, today: string = todayIso()): Promise<TransferOverview> {
  const ctx = await loadContext(db, budgetId, today);
  const view = waitingView(ctx);
  const mayLink = answerMayLink(ctx);
  return {
    rows: view.rows,
    pending: view.pending,
    methods: await store.listTransferLinkMethods(db, budgetId),
    linkable: new Set(view.suggestions.flatMap((s) => (realCandidates(s).length > 0 ? [s.id, ...realCandidates(s)] : []))),
    answerPairs: new Map([...answerPairsOf(ctx.plan)].filter(([a, b]) => mayLink(a, b))),
  };
}

/** Rows the matcher holds an opinion about (suggestions + pending), without the link-method query. */
export async function transferMatcherRowIds(
  db: Queryable,
  budgetId: string,
  today: string = todayIso(),
): Promise<string[]> {
  const view = waitingView(await loadContext(db, budgetId, today));
  return [...new Set([...view.rows.keys(), ...view.pending.keys()])];
}

/** The review list: each suggestion with its row and candidates (newest first). */
export async function listTransferSuggestions(db: Queryable, budgetId: string, accountId?: string, today: string = todayIso()) {
  const ctx = await loadContext(db, budgetId, today);
  const { byId, hints } = ctx;
  const suggestions = mergedSuggestions(ctx).filter(
    (s) => !accountId || [s.id, ...s.candidateIds].some((id) => byId.get(id)?.account_id === accountId),
  );
  const legIds = [...new Set(suggestions.flatMap((s) => [s.id, ...s.candidateIds]))];
  const texts = await listBankTexts(db, budgetId, legIds);
  const rules = await loadRenameRules(db, budgetId);
  const leg = (id: string) => {
    const r = byId.get(id)!;
    const hint = hints.get(id);
    const bankText = texts.get(id) ?? null;
    return {
      transaction_id: r.id,
      account_id: r.account_id,
      account_name: r.account_name,
      date: r.date,
      amount: Number(r.amount),
      payee_name: r.payee_name,
      bank_label: evidenceLabel(hint ? { category: hint.category, operationType: hint.operationType } : null),
      untouched: r.untouched_ledger && !hint?.blocked,
      bank_text: bankText,
      named_account_id: namedAccount(r, bankText, rules, ctx.readings.get(id)),
      category_id: r.category_id,
    };
  };
  const otherRow = (id: string) => {
    const r = byId.get(id)!;
    return { transaction_id: id, account_id: r.account_id, account_name: r.account_name, date: r.date };
  };
  const ruleOf = (s: MergedSuggestion, candidateId: string): PairViolation | undefined =>
    s.violations?.[candidateId] ??
    (s.identity.has(candidateId) ? (pairViolation(sideOf(byId.get(s.id)!), sideOf(byId.get(candidateId)!)) ?? undefined) : undefined);
  return suggestions
    .map((s) => ({
      id: s.id,
      confidence: s.confidence,
      basis: s.basis,
      identity_kind: s.identity.size > 0 ? strongest([...s.identity.values()].map((i) => i.kind)) : null,
      leg: leg(s.id),
      candidates: s.candidateIds.map((c) => {
        const rule = ruleOf(s, c);
        const identity = s.identity.get(c);
        const own = ctx.held.get(s.id);
        const held = own?.inflowId === c ? own : undefined;
        const says = held || isDoubtedPair(ctx, s) ? againstOrElsewhere(ctx, s.id, c) : identity ? [] : against(ctx, s.id, c);
        return {
          ...leg(c),
          days_apart: daysApart(byId.get(c)!.date, byId.get(s.id)!.date),
          identity: identity ? identityView(identity, ctx.accounts) : null,
          ...(says.length > 0 ? { identity_against: says } : {}),
          ...(held ? { waits: { reason: held.reason, other_rows: held.otherRows.map(otherRow) } } : {}),
          ...(rule ? { rule } : {}),
        };
      }),
    }))
    .sort((a, b) => b.leg.date.localeCompare(a.leg.date) || a.id.localeCompare(b.id));
}

const fieldsView = (f: PairIdentity['evidence'][number]['fields']) => ({
  document: f.document,
  bank: f.bank,
  branch: f.branch,
  account_number: f.accountNumber,
});

const identityView = (identity: PairIdentity, accounts: IdentityAccounts) => ({
  kind: identity.kind,
  evidence: identity.evidence.map((e) => ({
    transaction_id: e.rowId,
    account_id: e.accountId,
    kind: e.kind,
    fields: fieldsView(e.fields),
    also_fits: e.alsoFits.map((id) => ({ account_id: id, account_name: accounts.get(id)!.name })),
  })),
});

/**
 * The pairs that can be approved by identity: every candidate identity names, and which are `sure`. Read in the caller's
 * transaction.
 */
export async function identityPairs(
  db: Queryable,
  budgetId: string,
  today: string = todayIso(),
): Promise<{ outId: string; inId: string; toAccountId: string; kind: IdentityKind; sure: boolean }[]> {
  const { identity, byId } = await loadContext(db, budgetId, today);
  return identity.flatMap((s) =>
    s.candidates.map((c) => ({
      outId: s.id,
      inId: c.id,
      toAccountId: byId.get(c.id)!.account_id,
      kind: c.identity.kind,
      sure: s.confidence === 'sure',
    })),
  );
}

/**
 * The account a row waits for, else the one its bank text names: its import hint, else the account whose transfer payee holds the renaming rule
 * that wins the text today (the row was imported before that rule existed). Never the row's own account, nor one the bank's
 * own data about the other party rules out: identity beats a text rule.
 */
function namedAccount(r: store.TransferCandidateSql, bankText: string | null, rules: RenameRules, reading: PartyReading | undefined): string | null {
  const fromRule = bankText === null ? null : (matchingRule(rules, bankText.trim())?.transfer_account_id ?? null);
  if (r.transfer_account_id !== null) return r.transfer_account_id;
  const named = r.hint_account_id ?? fromRule;
  return named === null || named === r.account_id || rulesOut(reading, named) ? null : named;
}

/** Has the row its other side, or does it wait for one in another account than `accountId`? */
const isTaken = (r: store.TransferCandidateSql, accountId: string) =>
  r.transfer_transaction_id !== null || (r.transfer_account_id !== null && r.transfer_account_id !== accountId);
const alreadyTransfer = () => new HttpError(409, 'transaction is already a transfer', 'transfer_already_linked');

export interface TransferLinkWarning {
  transaction_id: string;
  counterpart_id: string;
  rule: PairViolation;
}

/** A person's claim on a row it links with one of `accountId`: not a transfer yet or waiting for that account, not used twice in one request, on budget. */
export function claimRow(r: store.TransferCandidateSql, accountId: string, used: Set<string>): void {
  if (isTaken(r, accountId) || used.has(r.id)) throw alreadyTransfer();
  if (!r.on_budget) throw new HttpError(400, 'only rows of on-budget accounts can be linked here', 'transfer_off_budget');
  used.add(r.id);
}

/** The account a person links a row to: in the budget, not the row's own, open and on budget (404 / 400 / 409). */
export async function transferTargetAccount(
  db: Queryable,
  budgetId: string,
  accountId: string,
  rowAccountId: string | null,
): Promise<{ id: string; name: string }> {
  const account = await store.getTransferAccount(db, budgetId, accountId);
  if (!account) throw new HttpError(404, 'account not found');
  if (account.id === rowAccountId) throw new HttpError(400, 'cannot transfer to the same account', 'cannot_transfer_to_same_account');
  if (account.closed) throw new HttpError(409, 'account is closed', 'account_closed');
  if (!account.on_budget) throw new HttpError(400, 'only rows of on-budget accounts can be linked here', 'transfer_off_budget');
  return account;
}

/** Create the mirrored leg of `row` in `accountId` and link both (no row was there). Returns the mirror and its balance deltas. */
async function linkMirror(
  client: PoolClient,
  budgetId: string,
  row: store.TransferCandidateSql,
  accountId: string,
  prevBlocked: boolean | null,
): Promise<{ mirrorId: string; deltas: BalanceDelta[] }> {
  const mirror = await insertMirror(client, budgetId, await legForMirror(client, row.id), accountId, {
    reconciliationTransfer: true,
  });
  const payee = await ensureTransferPayee(client, budgetId, accountId);
  await store.writeTransferLeg(client, row.id, accountId, mirror.mirrorId, payee);
  await store.insertTransferLink(client, budgetId, {
    transaction_id: row.id,
    peer_transaction_id: mirror.mirrorId,
    method: 'user',
    prev_payee_id: row.payee_id,
    prev_category_id: row.category_id,
    prev_blocked: prevBlocked,
    prev_hint_account_id: row.hint_account_id,
    prev_transfer_account_id: null,
    created_mirror: false,
  });
  await store.insertTransferLink(client, budgetId, {
    transaction_id: mirror.mirrorId,
    peer_transaction_id: row.id,
    method: 'user',
    prev_payee_id: null,
    prev_category_id: null,
    prev_blocked: null,
    prev_hint_account_id: null,
    prev_transfer_account_id: null,
    created_mirror: true,
  });
  await blockImportShadows(client, [row.id]);
  await store.setTransferMarks(client, budgetId, [row.id], null);
  await store.clearTransferHints(client, budgetId, [row.id]);
  return mirror;
}

/** What linking one row to an account did. */
export interface AccountLink {
  /** The other leg: the row found (or named) there, or the mirror created. */
  peerId: string;
  matched: boolean;
  deltas: BalanceDelta[];
  warning: TransferLinkWarning | null;
}

/**
 * Link `row` (already claimed in `used`) to `account`, the ONE per-row step of a person's link to an account
 * (POST /transfers/link with account_id, POST /transfers/assign): to `counterpartId` when given (a row of that account),
 * else to the free matching row there (`findCounterpartInAccount`), else a mirrored row created there, unless `row` waits for a
 * row that is still to come (409). A found pair that
 * breaks the account rules is still linked, with a warning. Balance deltas are returned, not applied.
 *
 * Without `counterpartId` it is a 409 `transfer_named_by_bank` when identity offers the row, or the one found, in a pair (the
 * person approves that pair instead), and when the other side of a row the bank data names an account for would be created.
 */
export async function linkRowToAccount(
  client: PoolClient,
  budgetId: string,
  row: store.TransferCandidateSql,
  account: { id: string },
  ctx: { used: Set<string>; counterpartId?: string; forceMirror?: boolean; bank: BankNamed; blocked: (id: string) => boolean | null },
): Promise<AccountLink> {
  let otherId = ctx.counterpartId;
  if (!otherId && ctx.bank.offered.has(row.id)) throw namedByBank();
  if (!otherId && !ctx.forceMirror) {
    otherId = await store.findCounterpartInAccount(client, budgetId, account.id, row.account_id, -Number(row.amount), row.date, store.TRANSFER_PAIR_DAYS);
    if (otherId && ctx.used.has(otherId)) otherId = undefined;
    if (otherId && ctx.bank.offered.has(otherId)) throw namedByBank();
  }
  if (!otherId) {
    if (row.transfer_account_id !== null) throw alreadyTransfer();
    if (ctx.bank.named.has(row.id)) throw namedByBank();
    const mirror = await linkMirror(client, budgetId, row, account.id, ctx.blocked(row.id));
    return { peerId: mirror.mirrorId, matched: false, deltas: mirror.deltas, warning: null };
  }
  // Read under a lock: an edit of its amount that runs meanwhile is seen, and one that comes now waits.
  await lockLiveTransactionsForAnswer(client, budgetId, [otherId]);
  const [other] = await store.getTransferRows(client, budgetId, [otherId]);
  if (!other) throw new HttpError(404, 'transaction not found');
  if (other.account_id !== account.id) throw new HttpError(400, 'the other row is not in that account', 'transfer_counterpart_account');
  return { peerId: other.id, matched: true, deltas: [], warning: await linkPair(client, budgetId, row, other, ctx) };
}

/** Link two rows a person paired (validated here: claimed, different accounts, equal and opposite amounts). */
async function linkPair(
  client: PoolClient,
  budgetId: string,
  row: store.TransferCandidateSql,
  other: store.TransferCandidateSql,
  ctx: { used: Set<string>; blocked: (id: string) => boolean | null },
): Promise<TransferLinkWarning | null> {
  claimRow(other, row.account_id, ctx.used);
  if (other.account_id === row.account_id) throw new HttpError(400, 'cannot transfer to the same account', 'cannot_transfer_to_same_account');
  if (Number(other.amount) !== -Number(row.amount) || Number(row.amount) === 0) {
    throw new HttpError(400, 'the two rows must have equal and opposite amounts', 'transfer_amount_mismatch');
  }
  const [out, inn] = Number(row.amount) < 0 ? [row, other] : [other, row];
  const extraHints = await listImportHints(client, [other.id]);
  await linkLegs(client, budgetId, out, inn, 'user', (id) => (id === other.id ? (extraHints.get(id)?.blocked ?? null) : ctx.blocked(id)));
  const violation = pairViolation(sideOf(out), sideOf(inn));
  return violation ? { transaction_id: row.id, counterpart_id: other.id, rule: violation } : null;
}

/**
 * Person-made links (POST /transfers/link). Validates every link before
 * writing (404 / 400 / 409). A counterpart pair that breaks the account rules
 * (transfer-matcher `pairViolation`) is still linked, with a warning.
 */
export async function linkByUser(
  client: PoolClient,
  budgetId: string,
  links: readonly { transaction_id: string; counterpart_id?: string; account_id?: string }[],
  rememberPayee: boolean,
): Promise<{ linked: string[]; rules_created: number; warnings: TransferLinkWarning[] }> {
  for (const l of links) {
    if (Boolean(l.counterpart_id) === Boolean(l.account_id)) {
      throw new HttpError(400, 'give exactly one of counterpart_id or account_id', 'transfer_link_target');
    }
  }
  const ids = [...new Set(links.flatMap((l) => [l.transaction_id, ...(l.counterpart_id ? [l.counterpart_id] : [])]))];
  // Locked before the amounts are compared.
  await lockLiveTransactionsForAnswer(client, budgetId, ids);
  const rows = new Map((await store.getTransferRows(client, budgetId, ids)).map((r) => [r.id, r]));
  if (rows.size !== ids.length) throw new HttpError(404, 'transaction not found');
  const hints = await listImportHints(client, ids);
  const bank = await readBankNamed(client, budgetId, links.filter((l) => l.account_id).map((l) => rows.get(l.transaction_id)!));
  const ctx = { used: new Set<string>(), bank, blocked: (id: string) => hints.get(id)?.blocked ?? null };
  const linked: string[] = [];
  const deltas: BalanceDelta[] = [];
  const rowPayees = new Set<string>();
  const warnings: TransferLinkWarning[] = [];

  for (const l of links) {
    const row = rows.get(l.transaction_id)!;
    claimRow(row, l.account_id ?? rows.get(l.counterpart_id!)!.account_id, ctx.used);
    // A row that waited has a transfer payee, which holds no answer.
    if (row.payee_id && row.transfer_account_id === null) rowPayees.add(row.payee_id);
    if (l.account_id) {
      const account = await transferTargetAccount(client, budgetId, l.account_id, row.account_id);
      const done = await linkRowToAccount(client, budgetId, row, account, ctx);
      deltas.push(...done.deltas);
      if (done.warning) warnings.push(done.warning);
      linked.push(row.id, done.peerId);
      continue;
    }
    const warning = await linkPair(client, budgetId, row, rows.get(l.counterpart_id!)!, ctx);
    if (warning) warnings.push(warning);
    linked.push(row.id, l.counterpart_id!);
  }

  if (deltas.length > 0) await applyBalanceDeltas(client, budgetId, deltas);
  let rulesCreated = 0;
  if (rememberPayee) {
    for (const payeeId of rowPayees) {
      // Only a payee without an answer gets one: the person's own answer is never overwritten.
      const answer = await getPayeeAnswer(client, payeeId, budgetId);
      if (answer !== null) continue;
      await writePayeeAnswer(client, payeeId, budgetId, { kind: 'transfer', account_id: null });
      rulesCreated += 1;
    }
  }
  return { linked, rules_created: rulesCreated, warnings };
}

async function legForMirror(client: PoolClient, id: string) {
  const r = await client.query(
    'SELECT id, account_id, date::text AS date, memo, amount, cleared, approved FROM transactions WHERE id = $1 FOR NO KEY UPDATE',
    [id],
  );
  return r.rows[0];
}

/**
 * Undo links (POST /transfers/unlink): restore both legs' previous payee,
 * category and import hint (a payee merged since: the one that was kept), delete legs the link created, unfreeze shadows that were not
 * frozen before, and mark both rows 'manual' so the matcher only suggests
 * them from now on. Returns the number of pairs unlinked.
 */
export async function unlinkTransfers(client: PoolClient, budgetId: string, ids: readonly string[]): Promise<number> {
  const live = await store.liveTransactionIdsInBudget(client, budgetId, ids);
  if (live.size !== new Set(ids).size) throw new HttpError(404, 'transaction not found');
  const links = await store.getTransferLinks(client, budgetId, ids);
  const record = new Map(links.map((l) => [l.transaction_id, l]));
  const pointers = await store.getTransferPointers(client, budgetId, [
    ...new Set(links.flatMap((l) => [l.transaction_id, l.peer_transaction_id])),
  ]);
  const done = new Set<string>();
  const deltas: BalanceDelta[] = [];
  const restored: string[] = [];
  const unblock: string[] = [];
  let count = 0;
  for (const id of ids) {
    const rec = record.get(id) ?? links.find((l) => l.peer_transaction_id === id);
    if (!rec || done.has(rec.transaction_id)) continue;
    const a = rec.transaction_id;
    const b = rec.peer_transaction_id;
    done.add(a);
    done.add(b);
    const ra = record.get(a);
    const rb = record.get(b);
    const pa = pointers.get(a);
    const pb = pointers.get(b);
    const stillLinked =
      ra && rb && pa && pb && !pa.deleted && !pb.deleted && pa.transfer_transaction_id === b && pb.transfer_transaction_id === a;
    if (stillLinked) {
      const kept: string[] = [];
      for (const r of [ra, rb]) {
        if (r.created_mirror) {
          deltas.push(...(await deleteMirror(client, budgetId, r.transaction_id)));
          continue;
        }
        await store.restoreUnlinkedLeg(client, r.transaction_id, { payeeId: r.prev_payee_id, categoryId: r.prev_category_id, transferAccountId: r.prev_transfer_account_id });
        kept.push(r.transaction_id);
        if (r.prev_blocked === false) unblock.push(r.transaction_id);
      }
      restored.push(...kept);
      await store.setTransferMarks(client, budgetId, kept, 'manual');
      await store.restoreLinkHints(client, budgetId, kept);
      count += 1;
    }
    await store.deleteTransferLinks(client, budgetId, [a, b]);
  }
  // Once for all of them: it reads the budget's merges. Before the shadows are unfrozen, as they take the payee it gives.
  await applyMergesToRows(client, budgetId, restored);
  await setImportShadowsBlocked(client, unblock, false);
  if (deltas.length > 0) await applyBalanceDeltas(client, budgetId, deltas);
  return count;
}

/**
 * The other leg an accepted transfer would pair with, by the one counterpart
 * rule (see store.freeCounterpart). Null when that account has no free row, so
 * an inflow's accept can refuse instead of inventing a leg.
 */
export async function freeTransferCounterpart(
  db: Queryable,
  budgetId: string,
  accountId: string,
  ownAccountId: string,
  amount: number,
  date: string,
): Promise<string | null> {
  const found = await store.findCounterpartInAccount(db, budgetId, accountId, ownAccountId, amount, date, store.TRANSFER_PAIR_DAYS);
  return found ?? null;
}

/** The transfer marks of these rows, by id; a row with no mark is null. */
export async function transferMarksOf(
  db: Queryable,
  budgetId: string,
  ids: readonly string[],
): Promise<Record<string, string | null>> {
  const unique = [...new Set(ids)];
  const marks: Record<string, string | null> = {};
  for (const id of unique) marks[id] = null;
  if (unique.length === 0) return marks;
  const found = await db.query<{ transaction_id: string; state: string }>(
    'SELECT transaction_id, state FROM transfer_marks WHERE budget_id = $1 AND transaction_id = ANY($2::text[])',
    [budgetId, unique],
  );
  for (const row of found.rows) marks[row.transaction_id] = row.state;
  return marks;
}

/**
 * PUT /transfers/marks: 404 unless every id is a live row of the budget. "Not a transfer" keeps the row's import hint (nothing
 * reads it while the row is marked) and the mark it had, and null gives that mark back: the row is judged again as it was, and a
 * pair the person had undone is still not the app's to link.
 */
export async function markTransfers(
  client: PoolClient,
  budgetId: string,
  ids: readonly string[],
  state: 'dismissed' | null,
): Promise<number> {
  const unique = [...new Set(ids)];
  const live = await store.liveTransactionIdsInBudget(client, budgetId, unique);
  if (live.size !== unique.length) throw new HttpError(404, 'transaction not found');
  return state === null ? store.restoreMarksBeforeDismissal(client, budgetId, unique) : store.setTransferMarks(client, budgetId, unique, state);
}

export interface TransferPayeeRowView extends BankDataVerdict {
  transaction_id: string;
  account_id: string;
  account_name: string;
  date: string;
  amount: number;
  bank_label: string | null;
  matched: boolean;
  match_transaction_id: string | null;
  candidate_count: number;
  identity_suggestion_id: string | null;
  bank_names: { account_id: string; account_name: string }[];
  bank_text: string | null;
  bank_fields: BankFields;
  other_party_is_own: boolean;
  bank_record?: BankRecord;
  /** For installed apps until the JSON is dropped (budget-wsl8); then null. */
  metadata: Record<string, unknown> | null;
}

const jsonObject = (value: unknown): Record<string, unknown> | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;

export interface TransferPayeeGroupView {
  payee_id: string;
  payee_name: string;
  answer: PayeeAnswer | null;
  rows: TransferPayeeRowView[];
  total: number;
  first_date: string;
  last_date: string;
  matched: number;
  ambiguous: number;
  unmatched: number;
  to_check: number;
  has_counterparties: boolean;
  suggested_account_id: string | null;
}

/**
 * The Transfers tab's payee cards (budget-8l4p): one card per payee whose
 * waiting rows look like transfers — rows the matcher holds an opinion about
 * (suggestion or pending answer row) with a payee, plus every waiting row of a
 * payee that already has a transfer answer (so its unmatched rows stay on the
 * card until the person creates their other side or changes the answer).
 */
export async function listTransferPayeeGroups(
  db: Queryable,
  budgetId: string,
  today: string = todayIso(),
): Promise<TransferPayeeGroupView[]> {
  const ctx = await loadContext(db, budgetId, today);
  const view = waitingView(ctx);
  // Loaded here, not at the top: `categorize` imports this feature's barrel and
  // reads `freeCounterpart` while its module body runs, so a static import would
  // make budget -> categorize -> budget a cycle that breaks at boot.
  const { payeeRowsWaitingForTransfer, readCategorizeTransferSuggestions } = await import('../../categorize');

  // A real match is a pair the matcher will link (not a refused pair): one
  // sure other side, or several candidates that still need the person. Count
  // both legs from the linkable suggestions so the cards agree with the
  // register and with create-peer validation.
  const linkable = view.suggestions
    .map((s) => ({ ...s, candidateIds: realCandidates(s) }))
    .filter((s) => s.candidateIds.length > 0);
  const identitySuggestionOf = new Map(view.suggestions.filter((s) => s.identity.size > 0).flatMap((s) => [...s.identity.keys()].map((id) => [id, s.id] as const)));
  for (const s of view.suggestions) if (s.identity.size > 0) identitySuggestionOf.set(s.id, s.id);
  const summaries = summarizeRows(linkable);
  const candidatesOf = new Map<string, string[]>();
  for (const s of linkable) {
    candidatesOf.set(s.id, [...(candidatesOf.get(s.id) ?? []), ...s.candidateIds]);
    for (const c of s.candidateIds) candidatesOf.set(c, [...(candidatesOf.get(c) ?? []), s.id]);
  }
  const candidateCount = new Map([...summaries].map(([id, row]) => [id, row.candidateCount]));

  const matcherRows = [...new Set([...view.rows.keys(), ...view.pending.keys()])];
  const [suggestionGroups, rules] = await Promise.all([
    readCategorizeTransferSuggestions(db, budgetId, matcherRows),
    store.listTransferRules(db, budgetId),
  ]);
  // An AI suggestion of an account the bank's own data rules out is not shown.
  const suggestedRows = suggestionGroups.flatMap((g) => g.rows.map((row) => ({ id: row.transaction_id, own: row.account_id, to: g.transfer_account_id })));
  const suggestedReadings = await readParties(db, budgetId, ctx.accounts, new Map(suggestedRows.map((row) => [row.id, row.own])));
  const suggestedAccountByRow = new Map(
    suggestedRows.filter((row) => !rulesOut(suggestedReadings.get(row.id), row.to)).map((row) => [row.id, row.to]),
  );

  const waitingByRule = await Promise.all(
    rules.map(async (rule) => ({
      payeeId: rule.payee_id,
      ids: await payeeRowsWaitingForTransfer(db, budgetId, rule.payee_id),
    })),
  );

  // The candidate read is prefiltered to rows the matcher can act on. Rule rows
  // waiting under a transfer answer may not be in that set, so fetch the missing
  // ids in the same candidate shape the unfiltered query used to hydrate them.
  const needed = new Set<string>([
    ...view.rows.keys(),
    ...view.pending.keys(),
    ...suggestedAccountByRow.keys(),
    ...waitingByRule.flatMap((r) => r.ids),
  ]);
  const missing = [...needed].filter((id) => !ctx.byId.has(id));
  const byId = new Map(ctx.byId);
  const hints = new Map(ctx.hints);
  const readings = new Map(ctx.readings);
  if (missing.length > 0) {
    const extra = await store.getTransferCandidatesByIds(db, budgetId, missing);
    for (const [id, reading] of await readParties(db, budgetId, ctx.accounts, new Map(extra.map((r) => [r.id, r.account_id])))) readings.set(id, reading);
    for (const r of extra) {
      byId.set(r.id, r);
      const hint = hintOf(r);
      if (hint) hints.set(r.id, hint);
    }
  }

  const byPayee = new Map<string, Set<string>>();
  const add = (payeeId: string | null, id: string) => {
    if (!payeeId) return;
    let set = byPayee.get(payeeId);
    if (!set) byPayee.set(payeeId, (set = new Set()));
    set.add(id);
  };
  for (const id of view.rows.keys()) add(byId.get(id)?.payee_id ?? null, id);
  for (const id of view.pending.keys()) add(byId.get(id)?.payee_id ?? null, id);
  for (const id of suggestedAccountByRow.keys()) add(byId.get(id)?.payee_id ?? null, id);
  // The person already said these are no transfers, also when the payee's answer says its rows are.
  for (const { payeeId, ids } of waitingByRule) {
    for (const id of ids) if (byId.get(id)?.mark !== 'dismissed') add(payeeId, id);
  }

  // Each row the payee's answer would take is on the card, also one that had no match before: linked, or left because the bank
  // data says something else.
  const partnerOf = lookup(identityPartners(ctx));
  const takenByAnswer = await answerTakes(db, budgetId, ctx, [...byPayee.keys()], (id) => byId.get(id)?.payee_id ?? null);
  for (const id of takenByAnswer.keys()) add(byId.get(id)!.payee_id, id);

  const allIds = [...byPayee.values()].flatMap((set) => [...set]);
  const [texts, records, originals, bankFields, answers, ownDocuments, withCounterparties] = await Promise.all([
    listBankTexts(db, budgetId, allIds),
    listBankRecords(db, budgetId, allIds),
    store.listRowMetadata(db, budgetId, allIds),
    listBankFields(db, budgetId, allIds),
    listPayeeAnswers(db, budgetId, [...byPayee.keys()]),
    listOwnDocuments(db, budgetId),
    payeesWithCounterparties(db, budgetId, [...byPayee.keys()]),
  ]);
  const groups: TransferPayeeGroupView[] = [];
  for (const [payeeId, ids] of byPayee) {
    const answer = answers.get(payeeId) ?? null;
    const rows: TransferPayeeRowView[] = [];
    const suggested = new Map<string, number>();
    for (const id of ids) {
      const r = byId.get(id);
      if (!r || r.payee_id !== payeeId) continue;
      const hint = hints.get(id);
      const take = takenByAnswer.get(id);
      const matched = take?.links ?? false;
      const count = matched ? 1 : (candidateCount.get(id) ?? 0);
      const suggestion = suggestedAccountByRow.get(id);
      if (suggestion) suggested.set(suggestion, (suggested.get(suggestion) ?? 0) + 1);
      rows.push({
        transaction_id: id,
        account_id: r.account_id,
        account_name: r.account_name,
        date: r.date,
        amount: Number(r.amount),
        bank_label: evidenceLabel(hint ? { category: hint.category, operationType: hint.operationType } : null),
        matched,
        match_transaction_id: matched ? take!.other : null,
        candidate_count: count,
        identity_suggestion_id: identitySuggestionOf.get(id) ?? null,
        bank_names: [...(readings.get(id)?.fits.keys() ?? [])].map((a) => ({ account_id: a, account_name: ctx.accounts.get(a)!.name })),
        ...bankVerdict(ctx, take?.partnerOf ?? partnerOf, id, take?.other, candidatesOf.get(id) ?? []),
        bank_text: texts.get(id) ?? null,
        bank_fields: bankFields.get(id) ?? NO_BANK_FIELDS,
        other_party_is_own: isOwnDocument(bankFields.get(id)?.document, ownDocuments),
        bank_record: records.get(id),
        metadata: jsonObject(originals.get(id)),
      });
    }
    if (rows.length === 0) continue;
    rows.sort((a, b) => b.date.localeCompare(a.date) || a.transaction_id.localeCompare(b.transaction_id));
    const dates = rows.map((r) => r.date);
    const suggestedAccount = [...suggested.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
    groups.push({
      payee_id: payeeId,
      payee_name: rows[0] && byId.get(rows[0].transaction_id)?.payee_name ? byId.get(rows[0].transaction_id)!.payee_name! : '',
      answer,
      rows,
      total: rows.reduce((sum, r) => sum + r.amount, 0),
      first_date: dates.reduce((a, b) => (a < b ? a : b)),
      last_date: dates.reduce((a, b) => (a > b ? a : b)),
      matched: rows.filter((r) => r.matched).length,
      ambiguous: rows.filter((r) => !r.matched && r.candidate_count > 0).length,
      unmatched: rows.filter((r) => r.candidate_count === 0).length,
      to_check: rows.filter((r) => r.bank_data !== null && !r.matched).length,
      has_counterparties: withCounterparties.has(payeeId),
      suggested_account_id: suggestedAccount,
    });
  }
  return groups.sort((a, b) => b.rows.length - a.rows.length || a.payee_name.localeCompare(b.payee_name));
}
