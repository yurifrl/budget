/**
 * Transfers between own accounts (server side, budget-mit6): load the budget's
 * candidate rows, run the pure matcher (transfer-matcher.ts) and write links.
 *
 * `linkTransfers` runs at the end of every connections sync and every `/bulk`
 * import for the budget (it replaced the card-payment-only pairing). It is
 * idempotent and only reads unlinked, uncategorized rows (bucketed by amount),
 * so it is also the backfill over the whole history.
 *
 * A link rewrites both legs exactly as app-made transfers do: the peer
 * account's `Transfer : <name>` payee, no category, pointers to each other.
 * What it replaced (payee, category, the sync shadow's `blocked` flag) is kept
 * in `transfer_links`, so unlinking (Undo) restores it. The bank text stays in
 * `import_payee_name*`; the shadows are blocked so later syncs leave the linked
 * rows frozen. Amounts, dates, cleared state, approval and import ids are not
 * touched.
 *
 * The link run also (budget-dldp): creates the mirror of a row the calling
 * import just stored when a transfer payee's renaming rule named an account no
 * bank feeds (the matcher's `mirrors`), and lets the bank's own row take the
 * place of a mirror when it arrives later (`adoptBankRowsForMirrors`), so a
 * mirror never counts the money twice.
 */
import type { PoolClient } from 'pg';

import type { Queryable } from '../../core/db';
import { HttpError } from '../../core/validate';
import { blockImportShadows, listImportHints, setImportShadowsBlocked, type ImportHint } from '../../connections';
import * as store from '../store/transfers';
import { bankKey } from './bank-key';
import { listBankTexts } from '../store/rename-apply';
import { applyBalanceDeltas, loadRenameRules, matchingRule, type BalanceDelta, type RenameRules } from './transactions';
import { deleteMirror, ensureTransferPayee, insertMirror } from './transfers';
import {
  daysApart,
  evidenceLabel,
  MAX_TRANSFER_DAYS_APART,
  matcherMark,
  pairViolation,
  planTransfers,
  readView,
  type MatchRow,
  type PairViolation,
  type PendingTransfer,
  type RowSuggestion,
  type Suggestion,
  type TransferPlan,
  type TransferRule,
} from './transfer-matcher';

const todayIso = (): string => new Date().toISOString().slice(0, 10);

interface Context {
  byId: Map<string, store.TransferCandidateSql>;
  hints: Map<string, ImportHint>;
  plan: TransferPlan;
}

function toMatchRow(r: store.TransferCandidateSql, hint: ImportHint | undefined): MatchRow {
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
    createdAt: r.created_at,
    categoryId: r.category_id,
    splitCount: Number(r.split_count),
    transferAccountId: r.transfer_account_id,
    transferTransactionId: r.transfer_transaction_id,
    untouched: r.untouched_ledger && !hint?.blocked,
    payeeId: r.payee_id,
    hint: hint ? { category: hint.category, operationType: hint.operationType } : null,
    mark: matcherMark(r.mark),
    bank: bankKey(r.institution),
    connectionId: r.connection_id,
    hintAccountId: r.hint_account_id,
    hintAccountConnected: r.hint_account_connected,
  };
}

const sideOf = (r: store.TransferCandidateSql) => ({ accountKind: r.kind, checking: r.checking, bank: bankKey(r.institution), connectionId: r.connection_id });

async function loadRules(db: Queryable, budgetId: string): Promise<Map<string, TransferRule>> {
  const rules = await store.listTransferRules(db, budgetId);
  return new Map(
    rules.map((r) => [
      r.payee_id,
      { mode: r.mode, accountId: r.account_id, noMatch: r.no_match, waitDays: Number(r.wait_days), since: r.since },
    ]),
  );
}

async function loadContext(db: Queryable, budgetId: string, today: string, fresh: ReadonlySet<string> = new Set()): Promise<Context> {
  const rows = await store.listTransferCandidates(db, budgetId);
  const hints = await listImportHints(db, rows.map((r) => r.id));
  const rules = await loadRules(db, budgetId);
  const plan = planTransfers(
    rows.map((r) => toMatchRow(r, hints.get(r.id))),
    rules,
    today,
    fresh,
  );
  return { byId: new Map(rows.map((r) => [r.id, r])), hints, plan };
}

interface LegFacts {
  id: string;
  account_id: string;
  account_name: string;
  payee_id: string | null;
  category_id: string | null;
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
      created_mirror: false,
    });
  }
  await blockImportShadows(client, [out.id, inn.id]);
  await store.setTransferMarks(client, budgetId, [out.id, inn.id], null);
  await store.clearTransferHints(client, budgetId, [out.id, inn.id]);
}

/**
 * Link every pair the matcher is sure of (auto-link rules and payee rules) and
 * return how many pairs were linked. Call inside the caller's transaction.
 */
export async function linkTransfers(
  client: PoolClient,
  budgetId: string,
  today: string = todayIso(),
  /** Rows the calling import just stored with a transfer hint (see `planTransfers`). */
  fresh: ReadonlySet<string> = new Set(),
): Promise<number> {
  const adopted = await adoptBankRowsForMirrors(client, budgetId);
  const { byId, hints, plan } = await loadContext(client, budgetId, today, fresh);
  const blocked = (id: string) => hints.get(id)?.blocked ?? null;
  for (const link of plan.links) {
    await linkLegs(client, budgetId, byId.get(link.outflowId)!, byId.get(link.inflowId)!, link.method, blocked);
  }
  // A hinted row alone whose account has no bank connection: the mirror its rule promised.
  const deltas: BalanceDelta[] = [];
  for (const m of plan.mirrors) {
    const row = byId.get(m.rowId)!;
    const made = await linkMirror(client, budgetId, row, m.accountId, 'rule', blocked(row.id));
    deltas.push(...made.deltas);
  }
  if (deltas.length > 0) await applyBalanceDeltas(client, budgetId, deltas);
  return adopted + plan.links.length + plan.mirrors.length;
}

/**
 * The bank's own row for a mirror arrived (budget-dldp): a mirror a link created in an account with a bank connection,
 * and exactly one later bank row there that could be the same money (and that row no other mirror's), are one row too
 * many. The bank row takes the mirror's place: the mirror is deleted (its balance reversed), the bank row is linked to the
 * leg as the mirror was (the leg keeps its link record, so unlink and an assignment's undo still restore it). Returns the
 * number of mirrors replaced.
 */
async function adoptBankRowsForMirrors(client: PoolClient, budgetId: string): Promise<number> {
  const pairs = oneToOne(await store.listAdoptableMirrors(client, budgetId, MAX_TRANSFER_DAYS_APART));
  if (pairs.length === 0) return 0;
  const deltas: BalanceDelta[] = [];
  for (const { mirror_id, leg_id, bank_row_id } of pairs) {
    const legRecord = await store.getTransferLink(client, budgetId, leg_id);
    const [leg, bank] = await store.getTransferRows(client, budgetId, [leg_id, bank_row_id]).then((rows) => [
      rows.find((r) => r.id === leg_id),
      rows.find((r) => r.id === bank_row_id),
    ]);
    if (!legRecord || !leg || !bank) continue;
    deltas.push(...(await deleteMirror(client, budgetId, mirror_id)));
    await store.deleteTransferLinks(client, budgetId, [mirror_id]);
    const hint = (await listImportHints(client, [bank.id])).get(bank.id);
    const legPayee = await ensureTransferPayee(client, budgetId, bank.account_id, bank.account_name);
    const bankPayee = await ensureTransferPayee(client, budgetId, leg.account_id, leg.account_name);
    await store.writeTransferLeg(client, leg.id, bank.account_id, bank.id, legPayee);
    await store.writeTransferLeg(client, bank.id, leg.account_id, leg.id, bankPayee);
    await store.insertTransferLink(client, budgetId, { ...legRecord, peer_transaction_id: bank.id });
    await store.insertTransferLink(client, budgetId, {
      transaction_id: bank.id,
      peer_transaction_id: leg.id,
      method: legRecord.method,
      prev_payee_id: bank.payee_id,
      prev_category_id: bank.category_id,
      prev_blocked: hint?.blocked ?? null,
      created_mirror: false,
    });
    await blockImportShadows(client, [bank.id]);
    await store.clearTransferHints(client, budgetId, [bank.id]);
  }
  if (deltas.length > 0) await applyBalanceDeltas(client, budgetId, deltas);
  return pairs.length;
}

/** Keep the pairs whose mirror has exactly one bank row and whose bank row exactly one mirror. */
export function oneToOne<T extends { mirror_id: string; bank_row_id: string }>(pairs: readonly T[]): T[] {
  const perMirror = new Map<string, number>();
  const perRow = new Map<string, number>();
  for (const p of pairs) {
    perMirror.set(p.mirror_id, (perMirror.get(p.mirror_id) ?? 0) + 1);
    perRow.set(p.bank_row_id, (perRow.get(p.bank_row_id) ?? 0) + 1);
  }
  return pairs.filter((p) => perMirror.get(p.mirror_id) === 1 && perRow.get(p.bank_row_id) === 1);
}

/** What the register list needs per row: suggestion summary, pending state, who linked it. */
export interface TransferOverview {
  rows: Map<string, RowSuggestion>;
  pending: Map<string, PendingTransfer>;
  methods: Map<string, 'auto' | 'rule' | 'user'>;
}

export async function transferOverview(db: Queryable, budgetId: string, today: string = todayIso()): Promise<TransferOverview> {
  const { plan } = await loadContext(db, budgetId, today);
  const view = readView(plan);
  return { rows: view.rows, pending: view.pending, methods: await store.listTransferLinkMethods(db, budgetId) };
}

/** The review list: each suggestion with its row and candidates (newest first). */
export async function listTransferSuggestions(db: Queryable, budgetId: string, accountId?: string, today: string = todayIso()) {
  const { byId, hints, plan } = await loadContext(db, budgetId, today);
  const suggestions = readView(plan).suggestions.filter(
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
      named_account_id: namedAccount(r, bankText, rules),
    };
  };
  return suggestions
    .map((s) => ({
      id: s.id,
      confidence: s.confidence,
      basis: s.basis,
      leg: leg(s.id),
      candidates: s.candidateIds.map((c) => ({
        ...leg(c),
        days_apart: daysApart(byId.get(c)!.date, byId.get(s.id)!.date),
        ...(s.violations?.[c] ? { rule: s.violations[c] } : {}),
      })),
    }))
    .sort((a, b) => b.leg.date.localeCompare(a.leg.date) || a.id.localeCompare(b.id));
}

/**
 * The account a row's bank text names: its import hint, else the account whose transfer payee holds the renaming rule
 * that wins the text today (the row was imported before that rule existed). Never the row's own account.
 */
function namedAccount(r: store.TransferCandidateSql, bankText: string | null, rules: RenameRules): string | null {
  const fromRule = bankText === null ? null : (matchingRule(rules, bankText.trim())?.transfer_account_id ?? null);
  const named = r.hint_account_id ?? fromRule;
  return named === r.account_id ? null : named;
}

const isLinked = (r: store.TransferCandidateSql) => r.transfer_account_id != null || r.transfer_transaction_id != null;

export interface TransferLinkWarning {
  transaction_id: string;
  counterpart_id: string;
  rule: PairViolation;
}

/** A person's claim on a row it links: not a transfer yet, not used twice in one request, on budget. */
export function claimRow(r: store.TransferCandidateSql, used: Set<string>): void {
  if (isLinked(r) || used.has(r.id)) throw new HttpError(409, 'transaction is already a transfer', 'transfer_already_linked');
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
  method: 'rule' | 'user',
  prevBlocked: boolean | null,
): Promise<{ mirrorId: string; deltas: BalanceDelta[] }> {
  const mirror = await insertMirror(client, budgetId, await legForMirror(client, row.id), accountId);
  const payee = await ensureTransferPayee(client, budgetId, accountId);
  await store.writeTransferLeg(client, row.id, accountId, mirror.mirrorId, payee);
  await store.insertTransferLink(client, budgetId, {
    transaction_id: row.id,
    peer_transaction_id: mirror.mirrorId,
    method,
    prev_payee_id: row.payee_id,
    prev_category_id: row.category_id,
    prev_blocked: prevBlocked,
    created_mirror: false,
  });
  await store.insertTransferLink(client, budgetId, {
    transaction_id: mirror.mirrorId,
    peer_transaction_id: row.id,
    method,
    prev_payee_id: null,
    prev_category_id: null,
    prev_blocked: null,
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
 * else to the free matching row there (`findCounterpartInAccount`), else a mirrored row created there. A found pair that
 * breaks the account rules is still linked, with a warning. Balance deltas are returned, not applied.
 */
export async function linkRowToAccount(
  client: PoolClient,
  budgetId: string,
  row: store.TransferCandidateSql,
  account: { id: string },
  ctx: { used: Set<string>; counterpartId?: string; blocked: (id: string) => boolean | null },
): Promise<AccountLink> {
  let otherId = ctx.counterpartId;
  if (!otherId) {
    otherId = await store.findCounterpartInAccount(client, budgetId, account.id, -Number(row.amount), row.date, store.TRANSFER_PAIR_DAYS);
    if (otherId && ctx.used.has(otherId)) otherId = undefined;
  }
  if (!otherId) {
    const mirror = await linkMirror(client, budgetId, row, account.id, 'user', ctx.blocked(row.id));
    return { peerId: mirror.mirrorId, matched: false, deltas: mirror.deltas, warning: null };
  }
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
  claimRow(other, ctx.used);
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
  const rows = new Map((await store.getTransferRows(client, budgetId, ids)).map((r) => [r.id, r]));
  if (rows.size !== ids.length) throw new HttpError(404, 'transaction not found');
  const hints = await listImportHints(client, ids);
  const ctx = { used: new Set<string>(), blocked: (id: string) => hints.get(id)?.blocked ?? null };
  const linked: string[] = [];
  const deltas: BalanceDelta[] = [];
  const rulePayees = new Set<string>();
  const warnings: TransferLinkWarning[] = [];

  for (const l of links) {
    const row = rows.get(l.transaction_id)!;
    claimRow(row, ctx.used);
    if (row.payee_id) rulePayees.add(row.payee_id);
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
    for (const payeeId of rulePayees) {
      const rule = await store.getPayeeTransferRule(client, budgetId, payeeId);
      if (!rule || rule.mode) continue;
      await store.setPayeeTransferRule(client, budgetId, payeeId, {
        mode: 'auto',
        accountId: null,
        noMatch: rule.no_match,
        waitDays: Number(rule.wait_days),
        since: 'now',
      });
      rulesCreated += 1;
    }
  }
  return { linked, rules_created: rulesCreated, warnings };
}

async function legForMirror(client: PoolClient, id: string) {
  const r = await client.query(
    'SELECT id, account_id, date::text AS date, memo, amount, cleared, approved FROM transactions WHERE id = $1',
    [id],
  );
  return r.rows[0];
}

/**
 * Undo links (POST /transfers/unlink): restore both legs' previous payee and
 * category, delete legs the link created, unfreeze shadows that were not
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
      const unblock: string[] = [];
      for (const r of [ra, rb]) {
        if (r.created_mirror) {
          deltas.push(...(await deleteMirror(client, budgetId, r.transaction_id)));
          continue;
        }
        await store.restoreUnlinkedLeg(client, r.transaction_id, { payeeId: r.prev_payee_id, categoryId: r.prev_category_id });
        kept.push(r.transaction_id);
        if (r.prev_blocked === false) unblock.push(r.transaction_id);
      }
      await setImportShadowsBlocked(client, unblock, false);
      await store.setTransferMarks(client, budgetId, kept, 'manual');
      count += 1;
    }
    await store.deleteTransferLinks(client, budgetId, [a, b]);
  }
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
  amount: number,
  date: string,
): Promise<string | null> {
  const found = await store.findCounterpartInAccount(db, budgetId, accountId, amount, date, store.TRANSFER_PAIR_DAYS);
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
    'SELECT transaction_id, state FROM transfer_marks WHERE budget_id = $1 AND transaction_id = ANY($2::uuid[])',
    [budgetId, unique],
  );
  for (const row of found.rows) marks[row.transaction_id] = row.state;
  return marks;
}

/** PUT /transfers/marks: 404 unless every id is a live row of the budget. */
export async function markTransfers(
  client: PoolClient,
  budgetId: string,
  ids: readonly string[],
  state: 'dismissed' | null,
): Promise<number> {
  const unique = [...new Set(ids)];
  const live = await store.liveTransactionIdsInBudget(client, budgetId, unique);
  if (live.size !== unique.length) throw new HttpError(404, 'transaction not found');
  // "Not a transfer" answers the question an import's hint asked.
  if (state !== null) await store.clearTransferHints(client, budgetId, unique);
  return store.setTransferMarks(client, budgetId, unique, state);
}
