/**
 * Transfer assignments (budget-dldp): "these rows are transfers with that account", as ONE step the person can take back.
 *
 * The Transfers tab groups the rows waiting as one side of a transfer by source (the account they are in, the direction
 * and the bank text) and assigns a source to an account; the register popover assigns
 * a source of one. Either way it is `assignTransfers`, in one transaction:
 *  - every row is linked to the account (`linkRowToAccount`: the named or matching row there, else a mirror);
 *  - the renaming rule, when asked for, must fire on every row's bank text (so the rule and the rows cannot disagree)
 *    and is added to the account's transfer payee, where it makes future imports of that text a transfer with the
 *    account (the matcher acts on the hint the rule gives them: transfer-matcher.ts);
 *  - the step is recorded with each row's previous mark and hint and whether the rule is new, which is all an undo reads.
 *
 * Writes take the budget's import lock exclusively, as applying a renaming rule does, so a bank sync of the budget and an
 * assignment never hold row locks in different orders.
 */
import type { PoolClient } from 'pg';

import type { Queryable } from '../../core/db';
import { HttpError } from '../../core/validate';
import { listImportHints } from '../../connections';
import { matchRule, normalizeRuleText, type RuleMatchType } from '@shared/domain/payees';
import { listBankTexts, lockBudgetImportWrites } from '../store/rename-apply';
import * as rulesStore from '../store/rename-rules';
import * as store from '../store/transfers';
import { addRenameRule } from './rename-rules';
import { applyBalanceDeltas, type BalanceDelta } from './transactions';
import { categoryAssignability } from '../store/categories';
import { answerableTransferRows } from '../store/category-rules';
import { lockLiveTransactionsForAnswer } from '../store/transactions';
import { readBankNamed } from './identity-read';
import { claimRow, linkByUser, linkRowToAccount, transferTargetAccount, unlinkTransfers } from './transfer-links';
import { updateTransactionInClient } from './transaction-update';
import type { StoredTransferMark } from './transfer-matcher';
import { ensureTransferPayee } from './transfer-payees';

export interface AssignInput {
  accountId: string;
  rows: readonly { transaction_id: string; counterpart_id?: string }[];
  rule: { match_type: RuleMatchType; condition: string } | null;
}

export interface AssignResult {
  assignment_id: string;
  linked: number;
  matched: number;
  mirrors: number;
  rule_id: string | null;
  rule_created: boolean;
}

/** Assign rows to an account as transfers (see the module doc). Call inside a transaction. */
export async function assignTransfers(client: PoolClient, budgetId: string, input: AssignInput): Promise<AssignResult> {
  await lockBudgetImportWrites(client, [budgetId], 'exclusive');
  const ids = input.rows.map((r) => r.transaction_id);
  if (new Set(ids).size !== ids.length) throw new HttpError(400, 'a row is listed twice', 'transfer_already_linked');
  await lockLiveTransactionsForAnswer(client, budgetId, [...ids, ...input.rows.flatMap((r) => r.counterpart_id ?? [])]);
  const rows = new Map((await store.getTransferRows(client, budgetId, ids)).map((r) => [r.id, r]));
  if (rows.size !== ids.length) throw new HttpError(404, 'transaction not found');
  // Every named other side is a row of this budget (404 before anything is written).
  const named = [...new Set(input.rows.flatMap((r) => (r.counterpart_id ? [r.counterpart_id] : [])))];
  if ((await store.liveTransactionIdsInBudget(client, budgetId, named)).size !== named.length) throw new HttpError(404, 'transaction not found');
  const account = await transferTargetAccount(client, budgetId, input.accountId, null);
  for (const row of rows.values()) {
    if (row.account_id === account.id) throw new HttpError(400, 'cannot transfer to the same account', 'cannot_transfer_to_same_account');
  }
  if (input.rule) await assertRuleFires(client, budgetId, input.rule, ids);

  const before = await store.getMarksAndHints(client, budgetId, ids);
  const hints = await listImportHints(client, ids);
  const bank = await readBankNamed(client, budgetId, input.rows.filter((r) => !r.counterpart_id).map((r) => rows.get(r.transaction_id)!));
  const ctx = { used: new Set<string>(), bank, blocked: (id: string) => hints.get(id)?.blocked ?? null };
  const deltas: BalanceDelta[] = [];
  let matched = 0;
  for (const r of input.rows) {
    const row = rows.get(r.transaction_id)!;
    claimRow(row, account.id, ctx.used);
    const done = await linkRowToAccount(client, budgetId, row, account, { ...ctx, counterpartId: r.counterpart_id });
    deltas.push(...done.deltas);
    if (done.matched) matched += 1;
  }
  if (deltas.length > 0) await applyBalanceDeltas(client, budgetId, deltas);

  const rule = input.rule ? await rememberRule(client, budgetId, account.id, input.rule) : null;
  const assignmentId = await store.insertAssignment(
    client,
    budgetId,
    { accountId: account.id, ruleId: rule?.id ?? null, ruleCreated: rule?.created ?? false },
    ids.map((id) => ({ transactionId: id, prevMark: before.get(id)?.mark ?? null, prevHint: before.get(id)?.hint ?? null })),
  );
  return {
    assignment_id: assignmentId,
    linked: ids.length,
    matched,
    mirrors: ids.length - matched,
    rule_id: rule?.id ?? null,
    rule_created: rule?.created ?? false,
  };
}

/** 400 unless the rule fires on every row's bank text (the text renaming rules read at import, trimmed as an import trims it). */
async function assertRuleFires(db: Queryable, budgetId: string, rule: NonNullable<AssignInput['rule']>, ids: readonly string[]): Promise<void> {
  const texts = await listBankTexts(db, budgetId, ids);
  const misses = ids.filter((id) => {
    const text = texts.get(id)?.trim();
    return !text || !matchRule({ ...rule, replacement: '' }, text);
  });
  if (misses.length > 0) {
    throw new HttpError(400, `The rule does not match the bank text of ${misses.length} of the rows.`, 'transfer_rule_mismatch', { count: misses.length });
  }
}

/** The rule on the account's transfer payee: the one it already holds, else a new one (409 when another payee holds it). */
async function rememberRule(
  db: Queryable,
  budgetId: string,
  accountId: string,
  rule: NonNullable<AssignInput['rule']>,
): Promise<{ id: string; created: boolean }> {
  const payeeId = await ensureTransferPayee(db, budgetId, accountId);
  const same = (await rulesStore.listPayeeRules(db, budgetId, payeeId)).find(
    (r) => r.match_type === rule.match_type && normalizeRuleText(r.condition.trim()) === normalizeRuleText(rule.condition.trim()),
  );
  if (same) return { id: same.id, created: false };
  const added = await addRenameRule(db, budgetId, payeeId, rule.match_type, rule.condition);
  return { id: added.id, created: true };
}

export interface UndoResult {
  unlinked: number;
  skipped: number;
  rule_removed: boolean;
  /** Pairs a category answer took apart that are still apart after its undo, as either row of them was changed since. */
  pairs_left_apart: number;
}

/** One row an answer step filled, with what it carried before (for the undo). */
export interface AnswerStepRow {
  transactionId: string;
  prevMark: StoredTransferMark | null;
  prevHint: string | null;
  prevCategoryId: string | null;
  /** The row it was linked to, when a category answer took that pair apart. */
  prevCounterpartId?: string | null;
}

/**
 * Record ONE application of a payee's standing answer (budget-oe8f), in the same ledger an assign step is recorded in,
 * so the Transfers tab lists both and `undoAssignment` takes either back. A category answer names the category it
 * filled; a transfer answer names only the payee (its optional default account is where a missing other side would be
 * created, never a restriction on the rows). The caller is inside the transaction that wrote the rows.
 */
export function recordAnswerStep(
  client: PoolClient,
  budgetId: string,
  step: { payeeId: string; categoryId: string | null; accountId: string | null; rows: readonly AnswerStepRow[] },
): Promise<string> {
  return store.insertAssignment(
    client,
    budgetId,
    { accountId: step.accountId, payeeId: step.payeeId, categoryId: step.categoryId, ruleId: null, ruleCreated: false },
    step.rows,
  );
}

/**
 * Take back one step (once): an assign step or a transfer answer unlinks its rows still linked (`unlinkTransfers`: a
 * mirror is deleted, a bank row gets its payee and category back, balances follow) and each gets back the mark and hint
 * it had before (a row that had a hint and no mark, and the rows of a pair that are both in the step, are marked `manual`:
 * the person just said "not that", so the matcher only suggests it again); a category answer clears exactly the category it set
 * and puts back what it replaced (`restoreReplaced`). The rule an assign step created is
 * removed while that payee still holds it. An identity step is undone like an assign step; its other rows keep the `manual`
 * mark an unlink leaves, so the next sync does not link by amount what the person just took back. Rows changed since (unlinked, moved, categorized by hand) are skipped. Call
 * inside a transaction.
 */
export async function undoAssignment(client: PoolClient, budgetId: string, assignmentId: string): Promise<UndoResult> {
  const { released, alreadyUndone, ...result } = await releaseStep(client, budgetId, assignmentId);
  if (alreadyUndone) return { ...result, pairs_left_apart: 0 };
  await restoreReplaced(client, budgetId, assignmentId, released);
  return { ...result, pairs_left_apart: await store.countPairsApart(client, budgetId, assignmentId) };
}

/**
 * What a category answer replaced comes back with its undo (budget-aide): the category an earlier answer had given, and the pairs
 * it took apart, unless the person changed either row since (`unchangedPairs`): linking them again would undo that unnoticed. The steps that did
 * those are open again.
 */
async function restoreReplaced(client: PoolClient, budgetId: string, assignmentId: string, released: readonly store.AssignmentRowSql[]): Promise<void> {
  const categories = new Map<string, boolean>();
  let restored = false;
  for (const { transaction_id: id, prev_category_id: categoryId } of released) {
    if (categoryId === null) continue;
    if (!categories.has(categoryId)) categories.set(categoryId, (await categoryAssignability(client, categoryId, budgetId)) === 'ok');
    if (!categories.get(categoryId)) continue;
    await updateTransactionInClient(client, { budgetId, id, patch: { category_id: categoryId }, subtransactions: undefined });
    restored = true;
  }
  const pairs = released.flatMap((r) => (r.category_step && r.counterpart_id ? [[r.transaction_id, r.counterpart_id] as const] : []));
  await lockLiveTransactionsForAnswer(client, budgetId, pairs.flat());
  const taken = new Set<string>();
  const { refused } = await answerableTransferRows(client, budgetId, pairs.flat());
  const unchanged = await store.unchangedPairs(client, budgetId, assignmentId, pairs.map(([id]) => id));
  const links = unchanged.flatMap(([id, other]) => {
    // Both rows of a pair can be in the step.
    if (taken.has(id) || taken.has(other) || refused.has(id) || refused.has(other)) return [];
    taken.add(id).add(other);
    return [{ transaction_id: id, counterpart_id: other }];
  });
  if (links.length > 0) await linkByUser(client, budgetId, links, false);
  if (restored || links.length > 0) await store.reopenReplacedSteps(client, budgetId, assignmentId, links.map((l) => l.transaction_id));
}

/** Take a step back without what it replaced, for a new answer that replaces both: `released` are the rows that still held it. */
export async function releaseStep(
  client: PoolClient,
  budgetId: string,
  assignmentId: string,
): Promise<Omit<UndoResult, 'pairs_left_apart'> & { released: store.AssignmentRowSql[]; alreadyUndone: boolean }> {
  await lockBudgetImportWrites(client, [budgetId], 'exclusive');
  const assignment = await store.lockAssignment(client, budgetId, assignmentId);
  if (!assignment) throw new HttpError(404, 'assignment not found');
  const rows = await store.listAssignmentRows(client, budgetId, assignmentId);
  if (assignment.undone) return { unlinked: 0, skipped: rows.length, rule_removed: false, released: [], alreadyUndone: true };
  const live = rows.filter((r) => r.still_linked);
  let unlinked = 0;

  if (assignment.category_id !== null) {
    // A category answer: the rows carry the category it filled and nothing else of it. Clear it through the register's own
    // write path, which also drops an import hint, so that comes back after it.
    for (const r of live) {
      await updateTransactionInClient(client, {
        budgetId,
        id: r.transaction_id,
        patch: { category_id: null },
        subtransactions: undefined,
      });
      if (r.prev_hint_account_id) await store.setTransferHint(client, budgetId, r.transaction_id, r.prev_hint_account_id);
      unlinked += 1;
    }
  } else if (live.length > 0) {
    unlinked = await unlinkTransfers(client, budgetId, live.map((r) => r.transaction_id));
    const step = new Set(live.map((r) => r.transaction_id));
    const byMark = new Map<string | null, string[]>();
    for (const r of live) {
      const mark = r.prev_mark ?? (r.prev_hint_account_id || step.has(r.counterpart_id ?? '') ? 'manual' : null);
      byMark.set(mark, [...(byMark.get(mark) ?? []), r.transaction_id]);
    }
    for (const [mark, ids] of byMark) await store.setTransferMarks(client, budgetId, ids, mark as StoredTransferMark | null);
    for (const r of live) {
      if (r.prev_hint_account_id) await store.setTransferHint(client, budgetId, r.transaction_id, r.prev_hint_account_id);
      if (r.counterpart_id && r.prev_counterpart_hint_account_id) await store.setTransferHint(client, budgetId, r.counterpart_id, r.prev_counterpart_hint_account_id);
    }
  }

  let ruleRemoved = false;
  if (assignment.rule_created && assignment.rule_id && assignment.account_id) {
    const payeeId = await ensureTransferPayee(client, budgetId, assignment.account_id);
    ruleRemoved = await rulesStore.deleteRule(client, budgetId, payeeId, assignment.rule_id);
  }
  await store.markAssignmentUndone(client, budgetId, assignmentId);
  return { unlinked, skipped: rows.length - live.length, rule_removed: ruleRemoved, released: live, alreadyUndone: false };
}

/** Recent assignments not undone that still have something to take back, newest first. */
export async function listAssignments(db: Queryable, budgetId: string, accountId: string | null) {
  const rows = await store.listAssignments(db, budgetId, accountId, 50);
  return rows
    .filter((r) => r.still_linked > 0 || r.rule_kept)
    .map((r) => ({ ...r, amount: Number(r.amount) }));
}
