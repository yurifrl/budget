/**
 * A payee's standing answer (budget-oe8f): ONE instruction covering every row
 * of that payee — "category C" or "transfer between my own accounts" — written
 * and applied in a single transaction.
 *
 * Setting an answer is three steps, never more: what the PREVIOUS answers did
 * and the new one contradicts is taken back (their recorded steps are undone,
 * so a row the person has since touched is left alone), the answer is written
 * to the two columns that hold it (`store/payees.writePayeeAnswer`), and the
 * rows waiting NOW are filled. Clearing is the same path with `null` and no
 * apply. A linked pair is only contradicted by a category: "transfer" again
 * and clearing keep it (budget-kgyk).
 *
 * "Waiting" is not re-invented here: the ids come from the shared waiting rules
 * (`store/category-rules.ts`), so the rows the person sees waiting under a
 * payee are exactly the rows the answer fills. A row that already has
 * a category is never one of them — that is how "never override what was set
 * by hand" is enforced, with a fact rather than a guess.
 *
 * A category answer writes through `updateTransactionInClient`, the same patch
 * path the register and the Categorize accept use (budget revision, transfer
 * handling and balance derivation shared). A transfer answer links each row to
 * the match the transfer matcher already found, in WHICHEVER account holds it:
 * the answer's `account_id` is only where a missing other side would be created
 * when the person asks for that, never a filter on matching (§17.1 of the
 * design). Rows with several possible other sides, or none, are counted and
 * left for the person.
 *
 * Every application is recorded as one step (`transfer_assignments`), so
 * `budget_transfers_assignment_undo` takes it back row by row.
 */
import type { PoolClient } from 'pg';

import type { PayeeAnswer } from '@shared/domain/payees';
import { cardLinks } from '@shared/domain/transfers';

import { HttpError } from '../../core/validate';
import { listImportHints } from '../../connections';
import { categoryAssignability } from '../store/categories';
import {
  REFUSED,
  payeeRowsWaitingForCategory,
  payeeRowsWaitingForTransfer,
} from '../store/category-rules';
import * as payeeAnswerStore from '../store/payee-answer';
import * as payeesStore from '../store/payees';
import { lockBudgetImportWrites } from '../store/rename-apply';
import { lockLiveTransactionsForAnswer } from '../store/transactions';
import * as transferStore from '../store/transfers';
import { applyBalanceDeltas, type BalanceDelta } from './transactions';
import { updateTransactionInClient } from './transaction-update';
import { recordAnswerStep, releaseStep, type AnswerStepRow } from './transfer-assign';
import { readBankNamed } from './identity-read';
import { cardPairs, claimRow, linkByUser, linkRowToAccount, transferOverview, transferTargetAccount } from './transfer-links';
import { assertNotTransferPayee } from './transfer-payees';

/** Why a row the answer could have filled was left alone. */
export type AnswerSkipReason = 'set_by_hand' | 'already_answered' | 'other_side_gone';

export interface AnswerResult {
  answer: PayeeAnswer | null;
  filled: number;
  reopened: number;
  ambiguous: number;
  unmatched: number;
  skipped: { reason: AnswerSkipReason; count: number }[];
  remaining: number;
  assignment_id: string | null;
}

/** What one application of an answer did, before it is recorded. */
interface Applied {
  rows: AnswerStepRow[];
  /** Money in whose pair a category answer took apart: it takes no category, and the undo links it again. */
  unpaired?: AnswerStepRow[];
  ambiguous: number;
  unmatched: number;
  otherSideGone: number;
}

const nothing: Applied = { rows: [], ambiguous: 0, unmatched: 0, otherSideGone: 0 };

/**
 * Set, change or clear the payee's answer and apply it. Call inside a
 * transaction (the route does, under a short lock timeout): the re-open, the
 * write and the fill are one step or none.
 */
export async function setPayeeAnswer(
  client: PoolClient,
  budgetId: string,
  payeeId: string,
  answer: PayeeAnswer | null,
): Promise<AnswerResult> {
  // The budget's import lock FIRST, exclusive, as every import-row writer takes it: a bank sync holds it (shared)
  // before it touches payees, so taking the payee row first would be a lock-order cycle (40P01). It also keeps a
  // sync out while the answer's rows are filled.
  await lockBudgetImportWrites(client, [budgetId], 'exclusive');
  const payee = await payeesStore.lockPayeeAnswer(client, payeeId, budgetId);
  if (!payee) throw new HttpError(404, 'payee not found');
  // An account's own transfer payee says what its rows are by existing; it
  // takes no answer (the same refusal renaming and hiding give).
  await assertNotTransferPayee(client, budgetId, payeeId);
  if (answer?.kind === 'category') {
    const check = await categoryAssignability(client, answer.category_id, budgetId);
    if (check === 'not_in_budget') throw new HttpError(400, 'category not found in budget', 'category_not_in_budget');
    if (check === 'not_assignable') {
      throw new HttpError(400, 'that category cannot be assigned to a transaction', 'category_not_assignable');
    }
  }
  if (answer?.kind === 'transfer' && answer.account_id) {
    await transferTargetAccount(client, budgetId, answer.account_id, null);
  }

  // What the new answer contradicts goes back to waiting first. A category an earlier answer filled always does; a pair
  // it linked only when the new answer is a category. Taking a pair apart holds its other side for the person, so
  // nothing would link it again (budget-kgyk). A kept step stays open: a later category still takes it back.
  const released = new Map<string, Released>();
  for (const step of await transferStore.listPayeeAnswerSteps(client, budgetId, payeeId)) {
    if (step.kind === 'transfer' && answer?.kind !== 'category') continue;
    // Another category does not change money in: the step that took its pair apart can still link it again.
    if (step.kind === 'category' && step.onlyUnpaired && answer?.kind === 'category') continue;
    for (const row of (await releaseStep(client, budgetId, step.id)).released) {
      released.set(row.transaction_id, step.kind === 'transfer' ? { counterpartId: row.counterpart_id } : { categoryId: step.categoryId });
    }
  }
  await payeesStore.writePayeeAnswer(client, payeeId, budgetId, answer);

  const applied =
    answer === null
      ? nothing
      : answer.kind === 'category'
        ? await fillWithCategory(client, budgetId, payeeId, answer.category_id, released)
        : await fillWithTransfers(client, budgetId, payeeId);

  const recorded = [...applied.rows, ...(applied.unpaired ?? [])];
  const assignmentId =
    recorded.length === 0
      ? null
      : await recordAnswerStep(client, budgetId, {
          payeeId,
          categoryId: answer?.kind === 'category' ? answer.category_id : null,
          accountId: answer?.kind === 'transfer' ? answer.account_id : null,
          rows: recorded,
        });

  const filled = new Set(applied.rows.map((r) => r.transactionId));
  const skipped = answer === null ? [] : await countSkipped(client, budgetId, payeeId, answer, applied);
  return {
    answer,
    filled: filled.size,
    reopened: [...released.keys()].filter((id) => !filled.has(id)).length,
    ambiguous: applied.ambiguous,
    unmatched: applied.unmatched,
    skipped,
    remaining: 0,
    assignment_id: assignmentId,
  };
}

/** What an earlier answer had done to a row that this one took back: the category it gave, or the row it linked it to. */
interface Released {
  categoryId?: string;
  counterpartId?: string | null;
}

/**
 * Give every row waiting for a category that category, through the register's own patch path. The rows an earlier answer just gave
 * up are among them, also those that look like transfers (budget-aide), and the step keeps what each had for its undo.
 */
async function fillWithCategory(
  client: PoolClient,
  budgetId: string,
  payeeId: string,
  categoryId: string,
  released: ReadonlyMap<string, Released>,
): Promise<Applied> {
  // The other row of a pair can be this payee's too without being in the step: a merge moved it here after the link.
  const freed = new Map(released);
  for (const [id, { counterpartId }] of released) if (counterpartId && !freed.has(counterpartId)) freed.set(counterpartId, { counterpartId: id });
  const waiting = await payeeRowsWaitingForCategory(client, budgetId, payeeId, new Set(freed.keys()));
  // Lock every candidate in id order, then re-check: a row categorized (or
  // moved to another payee) while this step waited is left alone, never
  // overwritten.
  const locked = await lockLiveTransactionsForAnswer(client, budgetId, waiting);
  // Setting a category drops the import hint of a row.
  const before = await transferStore.getMarksAndHints(client, budgetId, waiting);
  const stepRow = (id: string): AnswerStepRow => ({
    transactionId: id,
    prevMark: null,
    prevHint: before.get(id)?.hint ?? null,
    prevCategoryId: freed.get(id)?.categoryId ?? null,
    prevCounterpartId: freed.get(id)?.counterpartId ?? null,
  });
  const rows: AnswerStepRow[] = [];
  for (const id of waiting) {
    const row = locked.get(id);
    if (!row || row.category_id !== null || row.payee_id !== payeeId) continue;
    await updateTransactionInClient(client, { budgetId, id, patch: { category_id: categoryId }, subtransactions: undefined });
    rows.push(stepRow(id));
  }
  // A pair whose other row got the category is known by that one.
  const filled = new Set(rows.map((r) => r.transactionId));
  const unpaired = [...released].flatMap(([id, { counterpartId }]) => (counterpartId && !filled.has(id) && !filled.has(counterpartId) ? [stepRow(id)] : []));
  return { rows, unpaired, ambiguous: 0, unmatched: 0, otherSideGone: 0 };
}

/**
 * Pair every row waiting as one side of a transfer with the match the matcher
 * found. One sure match = one link; several candidates = ambiguous (the person
 * chooses); none = unmatched (the person may ask for the other side to be
 * created). Both legs of a pair that belong to this payee count once.
 */
async function fillWithTransfers(client: PoolClient, budgetId: string, payeeId: string): Promise<Applied> {
  const waiting = await payeeRowsWaitingForTransfer(client, budgetId, payeeId);
  const first = await transferOverview(client, budgetId);
  // Lock every row this step may touch — its waiting rows and the proposed
  // other sides — in id order, as fillWithCategory does. A register edit, a
  // payee move or a "not a transfer" answer that lands while this step waits
  // is then seen by the fresh pass below and left alone.
  const touching = new Set(waiting);
  for (const id of waiting) {
    const peer = first.answerPairs.get(id);
    if (peer) touching.add(peer);
  }
  const locked = await lockLiveTransactionsForAnswer(client, budgetId, [...touching]);
  const stillWaiting = new Set(await payeeRowsWaitingForTransfer(client, budgetId, payeeId));
  const plan = await transferOverview(client, budgetId);
  const refused = await refusedAnswerRows(client, budgetId, [...touching]);

  const links: { transaction_id: string; counterpart_id: string }[] = [];
  /** Rows this step has already spoken for (either leg of a planned pair). */
  const claimed = new Set<string>();
  let ambiguous = 0;
  let unmatched = 0;
  let otherSideGone = 0;
  for (const id of waiting) {
    if (claimed.has(id)) continue; // already the other leg of a pair planned above
    const state = locked.get(id);
    if (!state || state.category_id !== null || state.payee_id !== payeeId || !stillWaiting.has(id) || refused.has(id)) {
      // Changed while this step waited: the row is the person's now.
      continue;
    }
    const counterpartId = plan.answerPairs.get(id);
    if (!counterpartId) {
      // Several candidates, or held back by a manual mark, the account rules or the bank data: the person confirms.
      if (plan.rows.get(id)?.candidateCount) ambiguous += 1;
      else unmatched += 1;
      continue;
    }
    const peer = locked.get(counterpartId);
    if (!peer || peer.category_id !== null || refused.has(counterpartId)) {
      ambiguous += 1;
      continue;
    }
    if (claimed.has(counterpartId)) {
      // Two rows want the same other side; the first took it, this one waits
      // for a match of its own.
      otherSideGone += 1;
      continue;
    }
    claimed.add(id);
    claimed.add(counterpartId);
    links.push({ transaction_id: id, counterpart_id: counterpartId });
  }

  // The rows of THIS payee the step changed: its own legs, not the peers in
  // other accounts (an undo gives those back by unlinking the pair).
  const mine = [...claimed].filter((id) => locked.get(id)?.payee_id === payeeId);
  const before = await transferStore.getMarksAndHints(client, budgetId, mine);
  if (links.length > 0) {
    const result = await linkByUser(client, budgetId, links, false);
    if (result.warnings.length > 0) {
      // Planned pairs never break the account rules. If one somehow does, roll
      // the step back instead of silently accepting a rule-breaking link.
      throw new HttpError(409, 'a transfer link breaks an account rule');
    }
  }
  return {
    rows: mine.map((id) => ({
      transactionId: id,
      prevMark: before.get(id)?.mark ?? null,
      prevHint: before.get(id)?.hint ?? null,
      prevCategoryId: null,
    })),
    ambiguous,
    unmatched,
    otherSideGone,
  };
}

/** The rows among `ids` the person already answered "not a transfer". */
async function refusedAnswerRows(client: PoolClient, budgetId: string, ids: readonly string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const r = await client.query<{ id: string }>(
    `select t.id from public.transactions t
      where t.budget_id = $1 and t.id = any($2::text[]) and ${REFUSED}`,
    [budgetId, ids],
  );
  return new Set(r.rows.map((x) => x.id));
}

/**
 * The payee's other live rows, counted by why the answer left them alone: a
 * category (or, for a transfer answer, a link) the person set by hand (never
 * overwritten), or the answer already carried out before this step.
 */
async function countSkipped(
  client: PoolClient,
  budgetId: string,
  payeeId: string,
  answer: PayeeAnswer,
  applied: Applied,
): Promise<{ reason: AnswerSkipReason; count: number }[]> {
  const categoryId = answer.kind === 'category' ? answer.category_id : null;
  const rows = await payeeAnswerStore.countAnswerSkips(
    client,
    budgetId,
    payeeId,
    categoryId,
    applied.rows.map((r) => r.transactionId),
  );
  const counts: { reason: AnswerSkipReason; count: number }[] = [
    { reason: 'set_by_hand', count: rows.set_by_hand },
    { reason: 'already_answered', count: rows.already_answered },
    { reason: 'other_side_gone', count: applied.otherSideGone },
  ];
  return counts.filter((c) => c.count > 0);
}

/**
 * "Transfer" on one card (budget-5bjy): the answer for exactly these rows. A payee can be on several cards, one per counterparty, so
 * this never writes the payee's standing answer and never links its other rows. The pairs are the ones the page shows (`cardPairs`);
 * one that changed while this step waited for its locks is left alone.
 */
export async function answerCardRows(
  client: PoolClient,
  budgetId: string,
  transactionIds: readonly string[],
): Promise<{ assignment_id: string | null; linked: number; left: number }> {
  await lockBudgetImportWrites(client, [budgetId], 'exclusive');
  if (new Set(transactionIds).size !== transactionIds.length) throw new HttpError(400, 'a row is listed twice', 'transfer_already_linked');
  if ((await transferStore.liveTransactionIdsInBudget(client, budgetId, transactionIds)).size !== transactionIds.length) {
    throw new HttpError(404, 'transaction not found');
  }
  const shown = await cardPairs(client, budgetId, transactionIds);
  await lockLiveTransactionsForAnswer(client, budgetId, [...new Set([...transactionIds, ...shown.values()])]);
  const now = await cardPairs(client, budgetId, transactionIds);
  const { pairs, linked } = cardLinks(transactionIds, (id) => (now.get(id) === shown.get(id) ? now.get(id) : null));
  const left = transactionIds.length - linked.size;
  if (pairs.length === 0) return { assignment_id: null, linked: 0, left };

  const before = await transferStore.getMarksAndHints(client, budgetId, pairs.flat());
  const done = await linkByUser(client, budgetId, pairs.map(([id, other]) => ({ transaction_id: id, counterpart_id: other })), false);
  if (done.warnings.length > 0) throw new HttpError(409, 'a transfer link breaks an account rule');
  const rows = await transferStore.getTransferRows(client, budgetId, pairs.map(([, other]) => other));
  const accounts = new Set(rows.map((r) => r.account_id));
  const assignmentId = await transferStore.insertAssignment(
    client,
    budgetId,
    { accountId: accounts.size === 1 ? [...accounts][0]! : null, ruleId: null, ruleCreated: false },
    pairs.flatMap(([id, other]) =>
      (linked.has(other) ? [id, other] : [id]).map((row) => ({
        transactionId: row,
        prevMark: before.get(row)?.mark ?? null,
        prevHint: before.get(row)?.hint ?? null,
        prevCounterpartHint: before.get(row === id ? other : id)?.hint ?? null,
      })),
    ),
  );
  return { assignment_id: assignmentId, linked: linked.size, left };
}

export interface CreatePeersInput {
  payeeId: string;
  accountId: string;
  transactionIds: readonly string[];
}

export interface CreatePeersResult {
  /** Null when every row was skipped: nothing to take back. */
  assignment_id: string | null;
  created: number;
  skipped: number;
}

/**
 * Create the other side, in one account, for unmatched rows of ONE payee
 * (budget-8l4p). The person's explicit request (the Transfers tab's "Create the
 * other side"): every row must be shown for this payee (waiting for a transfer
 * answer, or unmatched in the transfer view) AND have no linkable other side in
 * any account. Each row is linked to a new mirrored row in `accountId` (flagged
 * as a reconciliation transfer by `linkMirror`) and the step is recorded in
 * `transfer_assignments` so Undo deletes the created rows. It never writes the
 * payee's standing answer. A row whose bank data names an account of the budget
 * is skipped and counted: its other side is never created.
 */
export async function createTransferPeers(
  client: PoolClient,
  budgetId: string,
  input: CreatePeersInput,
): Promise<CreatePeersResult> {
  await lockBudgetImportWrites(client, [budgetId], 'exclusive');
  const unique = [...new Set(input.transactionIds)];
  if (unique.length === 0) throw new HttpError(400, 'no rows to link', 'transfer_no_rows');
  if (unique.length !== input.transactionIds.length) throw new HttpError(400, 'a row is listed twice', 'transfer_already_linked');
  await lockLiveTransactionsForAnswer(client, budgetId, unique);
  const rows = new Map((await transferStore.getTransferRows(client, budgetId, unique)).map((r) => [r.id, r]));
  if (rows.size !== unique.length) throw new HttpError(404, 'transaction not found');
  if ((await payeesStore.getPayeeAnswer(client, input.payeeId, budgetId)) === undefined) {
    throw new HttpError(404, 'payee not found');
  }
  const target = await transferTargetAccount(client, budgetId, input.accountId, null);
  for (const row of rows.values()) {
    if (row.account_id === target.id) throw new HttpError(400, 'cannot transfer to the same account', 'cannot_transfer_to_same_account');
  }
  const waiting = new Set(await payeeRowsWaitingForTransfer(client, budgetId, input.payeeId));
  const overview = await transferOverview(client, budgetId);
  for (const id of unique) {
    const row = rows.get(id)!;
    if (row.payee_id !== input.payeeId) throw new HttpError(400, 'the row is not of this payee', 'transfer_payee_mismatch');
    if (!waiting.has(id) && !overview.rows.has(id) && !overview.pending.has(id)) {
      throw new HttpError(409, 'the row is not waiting for a transfer answer', 'transfer_not_waiting');
    }
    if (overview.linkable.has(id)) {
      throw new HttpError(409, 'the row has a matching other side in the budget', 'transfer_has_match');
    }
  }
  const bank = await readBankNamed(client, budgetId, [...rows.values()]);
  const creating = unique.filter((id) => !bank.named.has(id));
  const skipped = unique.length - creating.length;
  if (creating.length === 0) return { assignment_id: null, created: 0, skipped };
  const before = await transferStore.getMarksAndHints(client, budgetId, creating);
  const hints = await listImportHints(client, creating);
  const ctx = {
    used: new Set<string>(),
    forceMirror: true,
    bank,
    blocked: (id: string) => hints.get(id)?.blocked ?? null,
  };
  const deltas: BalanceDelta[] = [];
  for (const id of creating) {
    const row = rows.get(id)!;
    claimRow(row, target.id, ctx.used);
    const done = await linkRowToAccount(client, budgetId, row, target, ctx);
    deltas.push(...done.deltas);
  }
  if (deltas.length > 0) await applyBalanceDeltas(client, budgetId, deltas);
  const assignmentId = await transferStore.insertAssignment(
    client,
    budgetId,
    { accountId: target.id, ruleId: null, ruleCreated: false },
    creating.map((id) => ({
      transactionId: id,
      prevMark: before.get(id)?.mark ?? null,
      prevHint: before.get(id)?.hint ?? null,
    })),
  );
  return { assignment_id: assignmentId, created: creating.length, skipped };
}
