/**
 * Merging one or several payees into a kept one (budget-haib), and taking a
 * merge back. ONE implementation for both the single-payee route and the
 * multi-payee operation; the reference list lives in ../store/payee-merge.ts.
 *
 * The caller owns the transaction, the budget's import lock (exclusive, so a
 * running bank sync finishes or waits) and the short lock timeout.
 */
import type { OperationOutput } from '@shared/operation-contract';
import type { payeesMergeMany, payeesMergeUndo } from '@shared/contracts/budget';
import { payeeAnswerOf, type PayeeAnswer } from '@shared/domain/payees';

import type { Queryable } from '../../core/db';
import { HttpError } from '../../core/validate';
import { transferPayeeProtected } from './transfer-payees';
import { setRowPayees } from '../store/rename-apply';
import * as store from '../store/payee-merge';
import { writePayeeAnswer } from '../store/payees';
import type { PayeeNameHolder } from '../store/payees';

export type PayeeMergeManyResult = OperationOutput<typeof payeesMergeMany>;
export type PayeeMergeUndoResult = OperationOutput<typeof payeesMergeUndo>;

/** 409 naming the payee that already holds the name. Merge is only offered when it can work. */
export function payeeNameConflict(other: PayeeNameHolder): HttpError {
  if (other.transfer) {
    return new HttpError(409, `The name "${other.name}" is reserved for a transfer payee. Choose a different name.`, 'payee_name_reserved', { name: other.name });
  }
  if (other.deleted) {
    return new HttpError(409, `A deleted payee is already named "${other.name}". Choose a different name.`, 'payee_name_deleted_exists', { name: other.name });
  }
  return new HttpError(
    409,
    `A payee named "${other.name}" already exists. Choose a different name or use Consolidate to combine the payees.`,
    'payee_name_exists',
    { name: other.name },
  );
}

const PAYEE_NAME_UNIQUE = 'payees_budget_id_name_key';

function sameAnswer(a: PayeeAnswer | null, b: PayeeAnswer | null): boolean {
  if (a === null || b === null) return a === b;
  if (a.kind !== b.kind) return false;
  return a.kind === 'category' ? (b.kind === 'category' && a.category_id === b.category_id) : b.kind === 'transfer' && a.account_id === b.account_id;
}

function storedResult(rec: store.StoredMerge): PayeeMergeManyResult {
  return {
    merge_id: rec.id,
    target_id: rec.target_id,
    target_name: rec.target_name_after,
    sources: store.publicMergeSources(rec.sources),
    merged_transactions: rec.merged_transactions,
    merged_deleted_transactions: rec.merged_deleted_transactions,
    answer: {
      outcome: rec.answer_outcome as PayeeMergeManyResult['answer']['outcome'],
      answer: rec.target_answer_after,
      conflict: rec.answer_conflict,
    },
    rules_created: rec.rules_created,
    rules_moved: rec.rules_moved,
    rule_conditions: rec.rule_conditions,
  };
}

function sameSourceSet(a: readonly { id: string }[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const set = new Set(b);
  return a.every((x) => set.has(x.id));
}

export async function mergePayees(
  db: Queryable,
  budgetId: string,
  input: { sourceIds: readonly string[]; targetId: string; name?: string; source?: 'user' | 'jev' },
): Promise<PayeeMergeManyResult> {
  const sourceIds = [...new Set(input.sourceIds)];
  if (sourceIds.length === 0) throw new HttpError(400, 'choose at least one payee to consolidate');
  if (sourceIds.includes(input.targetId)) {
    throw new HttpError(400, 'cannot consolidate a payee with itself', 'cannot_merge_into_itself');
  }
  const requestedName = input.name?.trim();
  if (input.name !== undefined && !requestedName) throw new HttpError(400, 'name cannot be empty');

  const allIds = [input.targetId, ...sourceIds];
  const rows = await store.lockPayeesForMerge(db, budgetId, allIds);
  const byId = new Map(rows.map((row) => [row.id, row]));

  // Retrying the same request after it succeeded: the sources are tombstoned now, so find
  // the merge that did it and answer with it instead of merging again.
  if (rows.some((row) => sourceIds.includes(row.id) && row.deleted)) {
    const recent = await store.recentMergesForTarget(db, budgetId, input.targetId);
    const existing = recent.find(
      (rec) => sameSourceSet(rec.sources, sourceIds) && (requestedName === undefined || rec.target_name_after === requestedName),
    );
    if (existing) return storedResult(existing);
  }

  const target = byId.get(input.targetId);
  if (!target || target.deleted) throw new HttpError(404, 'target payee not found');
  const sources = sourceIds.map((id) => {
    const row = byId.get(id);
    if (!row || row.deleted) throw new HttpError(404, 'payee not found');
    return row;
  });
  for (const row of [...sources, target]) {
    if (row.transfer_account_id) throw transferPayeeProtected(row.name);
  }

  const targetNameBefore = target.name;
  const targetNameAfter = requestedName ?? targetNameBefore;
  if (targetNameAfter !== targetNameBefore) {
    const clash = await store.findNameClash(db, budgetId, targetNameAfter, allIds);
    if (clash) throw payeeNameConflict(clash);
  }

  const counts = await store.liveTransactionCounts(db, budgetId, sourceIds);
  const snapshots = sources.map((s) => ({
    id: s.id,
    name: s.name,
    hidden: s.hidden,
    transaction_count: counts.get(s.id) ?? 0,
  }));

  // Standing answer: the kept payee's wins; if only a merged payee has one, it is adopted;
  // disagreeing answers keep the target's (or none) and are reported as a conflict.
  const targetAnswerBefore = payeeAnswerOf(target);
  const sourceAnswers = sources.map((s) => payeeAnswerOf(s)).filter((a): a is PayeeAnswer => a !== null);
  const distinctAnswers: PayeeAnswer[] = [];
  for (const answer of sourceAnswers) {
    if (!distinctAnswers.some((other) => sameAnswer(other, answer))) distinctAnswers.push(answer);
  }
  let answerOutcome: 'kept' | 'adopted' | 'none' | 'conflict';
  let answerAfter: PayeeAnswer | null;
  let answerConflict = false;
  if (targetAnswerBefore !== null) {
    answerAfter = targetAnswerBefore;
    answerConflict = sourceAnswers.some((answer) => !sameAnswer(answer, targetAnswerBefore));
    answerOutcome = answerConflict ? 'conflict' : 'kept';
  } else if (distinctAnswers.length === 0) {
    answerOutcome = 'none';
    answerAfter = null;
  } else if (distinctAnswers.length === 1) {
    answerOutcome = 'adopted';
    answerAfter = distinctAnswers[0]!;
  } else {
    answerOutcome = 'conflict';
    answerAfter = null;
    answerConflict = true;
  }

  const mergeId = await store.newShortId(db);

  // Tombstone the merged payees under names nobody can hold, then rename the kept one.
  // Done before moving rows so synced rows' shadows record the kept payee's FINAL name.
  for (const s of snapshots) {
    await store.tombstonePayee(db, budgetId, s.id, mergeId);
  }
  if (targetNameAfter !== targetNameBefore) {
    try {
      await store.renamePayeeForMerge(db, budgetId, input.targetId, targetNameAfter);
    } catch (err) {
      const pgErr = err as { code?: string; constraint?: string };
      if (pgErr.code === '23505' && pgErr.constraint === PAYEE_NAME_UNIQUE) {
        const clash = await store.findNameClash(db, budgetId, targetNameAfter, allIds);
        throw payeeNameConflict(clash ?? { name: targetNameAfter, deleted: false, transfer: false });
      }
      throw err;
    }
  }
  // Transactions: live ones go through setRowPayees so synced rows' shadows keep the new
  // payee name; deleted ones are re-pointed too (undo needs them to come back in order).
  const transactions = await store.lockTransactionsOfPayees(db, budgetId, sourceIds);
  const liveMoved = await store.moveLiveTransactions(db, budgetId, transactions, input.targetId);
  const deletedIds = transactions.filter((t) => t.deleted).map((t) => t.id);
  const deletedMoved = await store.moveDeletedTransactions(db, budgetId, deletedIds, input.targetId);

  // Every other table that carries a payee_id (one list, in the store).
  const ledgerRows: { table_name: string; row_id: string; source_payee_id: string }[] = [];
  for (const table of store.RELATED_PAYEE_TABLES) {
    const moved = await store.moveRelatedRows(db, budgetId, table, sourceIds, input.targetId);
    for (const row of moved) ledgerRows.push({ table_name: table, row_id: row.row_id, source_payee_id: row.source_payee_id });
  }
  const formerNames = await store.moveFormerNames(db, budgetId, sourceIds, input.targetId);
  for (const row of formerNames) {
    ledgerRows.push({ table_name: 'transfer_payee_former_names', row_id: row.row_id, source_payee_id: row.source_payee_id });
  }

  // Renaming rules: every rule of a merged payee now belongs to the kept payee...
  const ruleLedger: { rule_id: string; action: 'created' | 'moved'; source_payee_id: string | null; match_type: string; condition: string }[] = [];
  const sourceRules = await store.lockRulesOfPayees(db, budgetId, sourceIds);
  for (const rule of sourceRules) {
    await store.moveRuleToPayee(db, budgetId, rule.id, input.targetId);
    ruleLedger.push({ rule_id: rule.id, action: 'moved', source_payee_id: rule.payee_id, match_type: rule.match_type, condition: rule.condition });
  }
  // ...and every disappearing name becomes an `is <old name>` rule on the kept payee so
  // future rows with that text land there instead of on a tombstoned row.
  const disappearing = [targetNameBefore, ...sources.map((s) => s.name)].filter((name) => name !== targetNameAfter);
  const ruleConditions: string[] = [];
  for (const name of [...new Set(disappearing)]) {
    const existing = await store.findRuleByMatch(db, budgetId, 'is', name);
    if (existing) {
      if (existing.payee_id !== input.targetId) {
        await store.moveRuleToPayee(db, budgetId, existing.id, input.targetId);
        ruleLedger.push({ rule_id: existing.id, action: 'moved', source_payee_id: existing.payee_id, match_type: existing.match_type, condition: existing.condition });
      }
      ruleConditions.push(name);
    } else {
      const created = await store.insertIsRule(db, budgetId, input.targetId, name);
      ruleLedger.push({ rule_id: created.id, action: 'created', source_payee_id: null, match_type: 'is', condition: name });
      ruleConditions.push(name);
    }
  }

  if (!sameAnswer(targetAnswerBefore, answerAfter)) {
    await writePayeeAnswer(db, input.targetId, budgetId, answerAfter);
  }

  const rulesCreated = ruleLedger.filter((r) => r.action === 'created').length;
  const rulesMoved = ruleLedger.filter((r) => r.action === 'moved').length;
  await store.insertMergeRecord(db, {
    source: input.source ?? 'user',
    id: mergeId,
    budgetId,
    targetId: input.targetId,
    targetNameBefore,
    targetNameAfter,
    targetAnswerBefore,
    targetAnswerAfter: answerAfter,
    sources: snapshots,
    mergedTransactions: liveMoved,
    mergedDeletedTransactions: deletedMoved,
    answerOutcome,
    answerConflict,
    rulesCreated,
    rulesMoved,
    ruleConditions,
  });
  await store.insertMergeTransactionLedger(
    db,
    mergeId,
    budgetId,
    transactions.map((t) => ({ transaction_id: t.id, source_payee_id: t.payee_id })),
  );
  await store.insertMergeRowLedger(db, mergeId, budgetId, ledgerRows);
  await store.insertMergeRuleLedger(db, mergeId, budgetId, ruleLedger);
  await store.discardPayeeHints(db, budgetId, [targetNameAfter, ...disappearing]);

  return {
    merge_id: mergeId,
    target_id: input.targetId,
    target_name: targetNameAfter,
    sources: store.publicMergeSources(snapshots),
    merged_transactions: liveMoved,
    merged_deleted_transactions: deletedMoved,
    answer: { outcome: answerOutcome, answer: answerAfter, conflict: answerConflict },
    rules_created: rulesCreated,
    rules_moved: rulesMoved,
    rule_conditions: ruleConditions,
  };
}

/**
 * Rows that were given back a payee recorded before (a link taken back): put each through the merges of that payee since, as the
 * merge does with the rows it finds. It ends on the kept payee, and undoing the merge gives it back its own.
 */
export async function applyMergesToRows(db: Queryable, budgetId: string, transactionIds: readonly string[]): Promise<void> {
  if (transactionIds.length === 0) return;
  const steps = await store.mergesOfRows(db, budgetId, transactionIds);
  if (steps.length === 0) return;
  await setRowPayees(db, budgetId, [...new Map(steps.map((s) => [s.transaction_id, s.kept_id]))].map(([id, payeeId]) => ({ id, payeeId })));
  for (const mergeId of new Set(steps.map((s) => s.merge_id))) {
    await store.insertMergeTransactionLedger(db, mergeId, budgetId, steps.filter((s) => s.merge_id === mergeId));
  }
}

function emptyUndo(mergeId: string, merge: store.StoredMerge): PayeeMergeUndoResult {
  return {
    merge_id: mergeId,
    restored_payees: 0,
    restored_transactions: 0,
    restored_rows: 0,
    restored_rules: 0,
    skipped: [{ what: 'target_changed', name: merge.target_name_after }],
  };
}

export async function undoPayeeMerge(db: Queryable, budgetId: string, mergeId: string): Promise<PayeeMergeUndoResult> {
  const rec = await store.lockMerge(db, budgetId, mergeId);
  if (!rec) throw new HttpError(404, 'consolidation not found');
  if (rec.reverted_at !== null) return emptyUndo(mergeId, rec);

  const target = await store.lockPayeeForUndo(db, budgetId, rec.target_id);
  if (!target || target.deleted) return emptyUndo(mergeId, rec);

  const sourceIds = rec.sources.map((s) => s.id);
  const skipped: PayeeMergeUndoResult['skipped'] = [];
  let restoredPayees = 0;
  let restoredTransactions = 0;
  let restoredRows = 0;
  let restoredRules = 0;

  // Name: the kept payee gets its old name back only while it still has the name the
  // merge gave it, and only if that old name is free. Done before restoring the sources
  // so a merge that renamed the target to a source's old name can give it back.
  if (rec.target_name_before !== rec.target_name_after && target.name === rec.target_name_after) {
    const clash = await store.findNameClash(db, budgetId, rec.target_name_before, [rec.target_id, ...sourceIds]);
    if (clash) {
      skipped.push({ what: 'payee_name', name: rec.target_name_before });
    } else {
      await store.renamePayeeForMerge(db, budgetId, rec.target_id, rec.target_name_before);
    }
  }

  // Put the merged payees back under their names (skipping any whose name was taken since).
  const restoredSourceIds: string[] = [];
  for (const source of rec.sources) {
    const ok = await store.restoreSourcePayee(db, budgetId, source.id, source.name, source.hidden);
    if (ok) {
      restoredPayees += 1;
      restoredSourceIds.push(source.id);
    } else {
      skipped.push({ what: 'payee_name', name: source.name });
    }
  }

  // Rows: only what still holds the kept payee the merge put it on.
  const livePairs = await store.lockRestorableLiveTransactions(db, mergeId, budgetId, rec.target_id, restoredSourceIds);
  if (livePairs.length > 0) {
    restoredTransactions += await setRowPayees(
      db,
      budgetId,
      livePairs.map((row) => ({ id: row.transaction_id, payeeId: row.source_payee_id })),
    );
  }
  restoredTransactions += await store.restoreDeletedTransactions(db, mergeId, budgetId, rec.target_id, restoredSourceIds);

  for (const table of store.RELATED_PAYEE_TABLES) {
    restoredRows += await store.restoreRelatedRows(db, mergeId, budgetId, table, rec.target_id, restoredSourceIds);
  }
  restoredRows += await store.restoreLinkPayees(db, mergeId, budgetId, rec.target_id, restoredSourceIds);
  restoredRows += await store.restoreFormerNames(db, mergeId, budgetId, rec.target_id, restoredSourceIds);

  // Rules: created ones go away while still as created; moved ones go back to their payee.
  for (const rule of await store.mergeRuleLedger(db, mergeId, budgetId)) {
    if (rule.action === 'created') {
      if (await store.deleteMergeRule(db, budgetId, rec.target_id, rule)) restoredRules += 1;
      else skipped.push({ what: 'rules', name: rule.condition });
    } else if (await store.moveMergeRuleBack(db, budgetId, rec.target_id, rule)) {
      restoredRules += 1;
    } else {
      skipped.push({ what: 'rules', name: rule.condition });
    }
  }

  // Answer: give the kept payee back its old answer only if nothing changed it since.
  const currentAnswer = payeeAnswerOf(target);
  if (!sameAnswer(currentAnswer, rec.target_answer_after)) {
    skipped.push({ what: 'answer', name: target.name });
  } else if (!sameAnswer(rec.target_answer_before, rec.target_answer_after)) {
    await writePayeeAnswer(db, rec.target_id, budgetId, rec.target_answer_before);
  }

  await store.markMergeReverted(db, budgetId, mergeId);
  await store.discardPayeeHints(db, budgetId, [target.name, rec.target_name_before, rec.target_name_after, ...rec.sources.map((s) => s.name)]);
  return {
    merge_id: mergeId,
    restored_payees: restoredPayees,
    restored_transactions: restoredTransactions,
    restored_rows: restoredRows,
    restored_rules: restoredRules,
    skipped,
  };
}
