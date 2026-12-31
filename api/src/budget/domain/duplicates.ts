/**
 * Potential duplicates (budget-slqx, budget-ylp1): one side of a transfer that
 * is not from the bank (created by the app at a person's request, or entered by
 * hand) and a real imported row in the same account that looks like the same
 * money. The person keeps the bank row or says they are not the same; both
 * decisions are undoable. Nothing is deleted before that. A whole transfer
 * entered by hand next to the bank's own two linked rows (budget-cxvi) is the
 * same question about two rows at once. SQL and the rule for what a pair is:
 * store/duplicates.ts.
 */
import type { PoolClient } from 'pg';

import type { Queryable } from '../../core/db';
import { HttpError } from '../../core/validate';
import { blockImportShadows, listImportHints, setImportShadowsBlocked } from '../../connections';
import { liveCategoryInBudget } from '../store/categories';
import * as store from '../store/duplicates';
import { getPayeeRow } from '../store/transfer-payees';
import { lockBudgetImportWrites, listBankTexts } from '../store/rename-apply';
import * as transferStore from '../store/transfers';
import { applyMergesToRows } from './payee-merge';
import { applyBalanceDeltas, deriveDeltas } from './transactions';
import { daysApart, type StoredTransferMark } from './transfer-matcher';
import { ensureTransferPayee } from './transfer-payees';
import { deleteMirror, ordinaryPayeeOfImport } from './transfers';

export interface DuplicateSideView {
  transaction_id: string;
  date: string;
  amount: number;
  payee_id: string | null;
  payee_name: string | null;
  bank_text: string | null;
}

export interface DuplicatePairView {
  source: 'created' | 'by_hand';
  account_id: string;
  account_name: string;
  reconciliation: DuplicateSideView;
  bank: DuplicateSideView;
  days_apart: number;
  other_account_id: string | null;
  other_account_name: string | null;
  other_side_waits: boolean;
  loses_category_id: string | null;
  loses_memo: boolean;
}

/** The list the Potential duplicates tab shows. */
export async function listDuplicates(db: Queryable, budgetId: string): Promise<DuplicatePairView[]> {
  const rows = await store.listDuplicatePairs(db, budgetId);
  if (rows.length === 0) return [];
  const ids = [...new Set(rows.flatMap((r) => [r.reconciliation_id, r.bank_id]))];
  const texts = await listBankTexts(db, budgetId, ids);
  return rows.map((r) => ({
    source: r.source,
    account_id: r.account_id,
    account_name: r.account_name,
    reconciliation: {
      transaction_id: r.reconciliation_id,
      date: r.reconciliation_date,
      amount: Number(r.reconciliation_amount),
      payee_id: r.reconciliation_payee_id,
      payee_name: r.reconciliation_payee_name,
      bank_text: texts.get(r.reconciliation_id) ?? null,
    },
    bank: {
      transaction_id: r.bank_id,
      date: r.bank_date,
      amount: Number(r.bank_amount),
      payee_id: r.bank_payee_id,
      payee_name: r.bank_payee_name,
      bank_text: texts.get(r.bank_id) ?? null,
    },
    days_apart: daysApart(r.reconciliation_date, r.bank_date),
    other_account_id: r.other_account_id,
    other_account_name: r.other_account_name,
    other_side_waits: r.other_side_waits,
    loses_category_id: r.loses_category_id,
    loses_memo: losesMemo(r.reconciliation_memo, r.bank_memo),
  }));
}

interface TransferRowsView {
  out_transaction_id: string;
  out_date: string;
  in_transaction_id: string;
  in_date: string;
}

export interface DoubleTransferView {
  from_account_id: string;
  from_account_name: string;
  to_account_id: string;
  to_account_name: string;
  amount: number;
  by_hand: TransferRowsView;
  bank: TransferRowsView;
  loses_category_id: string | null;
  loses_memo: boolean;
}

/** Transfers that are there twice: one item for each entered by hand, and no transfer from the bank in two of them. */
export async function listDoubles(db: Queryable, budgetId: string): Promise<DoubleTransferView[]> {
  const used = new Set<string>();
  const doubles = (await store.listDoubleTransfers(db, budgetId)).filter((d) => {
    if (d.dismissed || used.has(d.hand_out_id) || used.has(d.bank_out_id)) return false;
    used.add(d.hand_out_id).add(d.bank_out_id);
    return true;
  });
  return doubles.map((d) => ({
    from_account_id: d.from_account_id,
    from_account_name: d.from_account_name,
    to_account_id: d.to_account_id,
    to_account_name: d.to_account_name,
    amount: Number(d.amount),
    by_hand: { out_transaction_id: d.hand_out_id, out_date: d.hand_out_date, in_transaction_id: d.hand_in_id, in_date: d.hand_in_date },
    bank: { out_transaction_id: d.bank_out_id, out_date: d.bank_out_date, in_transaction_id: d.bank_in_id, in_date: d.bank_in_date },
    loses_category_id: d.loses_category_id,
    loses_memo: losesMemo(d.hand_out_memo, d.bank_out_memo) || losesMemo(d.hand_in_memo, d.bank_in_memo),
  }));
}

interface TransferRows {
  out: store.DuplicateTxnSql;
  inn: store.DuplicateTxnSql;
}

interface DoubleTransferRows {
  double: store.DoubleTransferSql;
  hand: TransferRows;
  bank: TransferRows;
}

/** Lock the four rows of a double transfer, given its two money-out rows, and check that it still is one. */
async function loadDouble(client: Queryable, budgetId: string, handOutId: string, bankOutId: string): Promise<DoubleTransferRows | undefined> {
  const lock = async (outId: string) => {
    const out = await store.getDuplicateTransaction(client, budgetId, outId, true);
    const inn = out?.transfer_transaction_id && (await store.getDuplicateTransaction(client, budgetId, out.transfer_transaction_id, true));
    return out && inn ? { out, inn } : undefined;
  };
  const [hand, bank] = [await lock(handOutId), await lock(bankOutId)];
  const [double] = await store.listDoubleTransfers(client, budgetId, { handOutId, bankOutId });
  return double && hand && bank && { double, hand, bank };
}

/** The two are no (longer a) potential duplicate, or one of them is not in the budget. The code tells this from any other 404. */
const pairChanged = () => new HttpError(404, 'potential duplicate not found', 'duplicate_pair_changed');

interface DuplicatePairRows {
  reconciliation: store.DuplicateTxnSql;
  bank: store.DuplicateTxnSql;
  /** Null when the row that is not from the bank waits for its other side (budget-hl7l). */
  other: store.DuplicateTxnSql | null;
}

/** Lock the rows of a pair and check that they still are one (`store.isDuplicatePair`); 404 otherwise. */
async function loadPair(client: Queryable, budgetId: string, reconciliationId: string, bankTransactionId: string): Promise<DuplicatePairRows> {
  const reconciliation = await store.getDuplicateTransaction(client, budgetId, reconciliationId, true);
  const bank = await store.getDuplicateTransaction(client, budgetId, bankTransactionId, true);
  const otherId = reconciliation?.transfer_transaction_id ?? null;
  const other = otherId === null ? null : ((await store.getDuplicateTransaction(client, budgetId, otherId, true)) ?? null);
  if (!reconciliation || !bank || !(await store.isDuplicatePair(client, budgetId, reconciliationId, bankTransactionId))) {
    throw pairChanged();
  }
  return { reconciliation, bank, other };
}

function rowSnapshot(row: store.DuplicateTxnSql): store.KeepRowSnapshot {
  return {
    id: row.id,
    account_id: row.account_id,
    transfer_account_id: row.transfer_account_id,
    transfer_transaction_id: row.transfer_transaction_id,
    payee_id: row.payee_id,
    category_id: row.category_id,
  };
}

/** Is a memo gone with the row that is deleted? A bank row without one takes it over (`takenOver`). */
const losesMemo = (deleted: string | null, kept: string | null) => !!deleted?.trim() && !!kept && deleted.trim() !== kept.trim();

/** The memo and the flag of the row that is deleted, where the bank row `k` has none. */
function takenOver(r: store.DuplicateTxnSql, k: store.DuplicateTxnSql): store.WrittenByKeep {
  const flag = k.flag_color === null && k.flag_name === null;
  return {
    written_memo: !k.memo && r.memo?.trim() ? r.memo : null,
    written_flag_color: flag ? r.flag_color : null,
    written_flag_name: flag ? r.flag_name : null,
  };
}

/**
 * Keep the real bank row: it takes the place of the row that is not from the bank in the transfer, and that row is deleted. When it
 * waited for its other side (budget-hl7l), the bank row waits for the same account instead.
 */
export async function keepDuplicateBankRow(
  client: PoolClient,
  budgetId: string,
  input: { reconciliationId: string; bankTransactionId: string },
): Promise<{ step_id: string }> {
  await lockBudgetImportWrites(client, [budgetId], 'exclusive');
  const { reconciliation: r, bank: k, other: o } = await loadPair(
    client,
    budgetId,
    input.reconciliationId,
    input.bankTransactionId,
  );

  const links = await transferStore.getTransferLinks(client, budgetId, o ? [r.id, o.id] : [r.id]);
  const markHint = (await transferStore.getMarksAndHints(client, budgetId, [k.id])).get(k.id) ?? {
    mark: null,
    before: null,
    hint: null,
  };
  const bankHint = (await listImportHints(client, [k.id])).get(k.id);
  const snapshot: store.KeepSnapshot = {
    version: 1,
    reconciliation: { ...rowSnapshot(r), amount: r.amount, cleared: r.cleared },
    bank: {
      ...rowSnapshot(k),
      mark: markHint.mark,
      mark_before: markHint.before,
      hint: markHint.hint,
      shadow_blocked: bankHint ? bankHint.blocked : null,
    },
    other: o && rowSnapshot(o),
    links,
  };

  const deltas = await deleteMirror(client, budgetId, r.id);
  if (o) {
    const bankPayee = r.payee_id ?? (await ensureTransferPayee(client, budgetId, o.account_id));
    const otherPayee = o.payee_id ?? (await ensureTransferPayee(client, budgetId, k.account_id));
    // A side of a transfer to or from an account outside the budget keeps its category.
    await transferStore.writeTransferLeg(client, k.id, o.account_id, o.id, bankPayee, { clearCategory: false });
    await transferStore.writeTransferLeg(client, o.id, k.account_id, k.id, otherPayee, { clearCategory: false });

    await transferStore.deleteTransferLinks(client, budgetId, [r.id, o.id, k.id]);
    const oldOtherLink = links.find((l) => l.transaction_id === o.id);
    await transferStore.insertTransferLink(client, budgetId, {
      transaction_id: o.id,
      peer_transaction_id: k.id,
      method: oldOtherLink?.method ?? 'user',
      // Without a record its payee is the transfer's, which an unlink must not leave on a row that is no transfer.
      prev_payee_id: oldOtherLink ? oldOtherLink.prev_payee_id : await ordinaryPayeeOfImport(client, budgetId, o.import_payee_name),
      prev_category_id: oldOtherLink ? oldOtherLink.prev_category_id : o.category_id,
      prev_blocked: oldOtherLink?.prev_blocked ?? null,
      prev_hint_account_id: oldOtherLink?.prev_hint_account_id ?? null,
      prev_transfer_account_id: oldOtherLink?.prev_transfer_account_id ?? null,
      created_mirror: oldOtherLink?.created_mirror ?? false,
    });
    await transferStore.insertTransferLink(client, budgetId, {
      transaction_id: k.id,
      peer_transaction_id: o.id,
      method: 'user',
      prev_payee_id: snapshot.bank.payee_id,
      prev_category_id: snapshot.bank.category_id,
      prev_blocked: snapshot.bank.shadow_blocked,
      prev_hint_account_id: snapshot.bank.hint,
      prev_transfer_account_id: snapshot.bank.transfer_account_id,
      created_mirror: false,
    });
  } else {
    const account = r.transfer_account_id!;
    await transferStore.writeTransferLeg(client, k.id, account, null, r.payee_id ?? (await ensureTransferPayee(client, budgetId, account)), { clearCategory: false });
  }
  const written = takenOver(r, k);
  await store.writeTakenOver(client, k.id, k.category_id ?? r.category_id, written);
  await transferStore.clearCategoryOfOnBudgetTransfers(client, budgetId, o ? [k.id, o.id] : [k.id]);
  await blockImportShadows(client, [k.id]);
  // A row that waits hands on what the person decided about it: the app must not link or offer the bank row where it would not have
  // done that with the created one.
  const decided = o ? undefined : (await transferStore.getMarksAndHints(client, budgetId, [r.id])).get(r.id);
  await setMarks(client, budgetId, k.id, null, decided?.before ?? null, decided?.mark ?? null);
  await transferStore.clearTransferHints(client, budgetId, [k.id]);
  await applyBalanceDeltas(client, budgetId, deltas);
  const stepId = await store.insertDuplicateStep(client, budgetId, {
    kind: 'keep',
    reconciliationId: r.id,
    bankTransactionId: k.id,
    otherTransactionId: o?.id ?? null,
    snapshot,
    written,
  });
  return { step_id: stepId };
}

/**
 * Keep the bank's transfer: both rows entered by hand are deleted. The bank row of each side gets their memo and flag where it has
 * none, and next to an account outside the budget the category; nothing else on the bank's rows changes.
 */
export async function keepBankTransfer(
  client: PoolClient,
  budgetId: string,
  input: { handOutId: string; bankOutId: string },
): Promise<{ step_id: string }> {
  await lockBudgetImportWrites(client, [budgetId], 'exclusive');
  const rows = await loadDouble(client, budgetId, input.handOutId, input.bankOutId);
  if (!rows) throw pairChanged();
  const { double, hand, bank } = rows;
  const deltas = [
    ...(await deleteMirror(client, budgetId, double.hand_out_id)),
    ...(await deleteMirror(client, budgetId, double.hand_in_id)),
  ];
  await applyBalanceDeltas(client, budgetId, deltas);
  const categoryTo = { out: double.gives_out_category ? double.bank_out_id : null, in: double.gives_in_category ? double.bank_in_id : null };
  if (categoryTo.out) await store.giveCategory(client, budgetId, double.hand_out_id, categoryTo.out);
  if (categoryTo.in) await store.giveCategory(client, budgetId, double.hand_in_id, categoryTo.in);
  const [written, writtenIn] = [takenOver(hand.out, bank.out), takenOver(hand.inn, bank.inn)];
  await store.writeTakenOver(client, bank.out.id, null, written);
  await store.writeTakenOver(client, bank.inn.id, null, writtenIn);
  const stepId = await store.insertDuplicateStep(client, budgetId, {
    kind: 'keep_pair',
    reconciliationId: double.hand_out_id,
    bankTransactionId: double.bank_out_id,
    otherTransactionId: double.hand_in_id,
    snapshot: null,
    written,
    categoryTo,
    bankIn: { id: bank.inn.id, written: writtenIn },
  });
  return { step_id: stepId };
}

/** Take `keepBankTransfer` back: both rows live and linked again, whatever became of the bank's rows since. */
async function undoKeepBankTransfer(client: Queryable, budgetId: string, step: store.DuplicateStepSql): Promise<boolean> {
  const ids: [string, string] = [step.reconciliation_id, step.other_transaction_id!];
  const restored = await store.restoreTransferRows(client, budgetId, ids);
  if (restored.length === 0) return false;
  await store.clearTakenOver(client, step.bank_transaction_id, step);
  if (step.bank_in_transaction_id) {
    await store.clearTakenOver(client, step.bank_in_transaction_id, {
      written_memo: step.written_in_memo,
      written_flag_color: step.written_in_flag_color,
      written_flag_name: step.written_in_flag_name,
    });
  }
  if (step.out_category_to) await store.takeCategoryBack(client, budgetId, ids[0], step.out_category_to);
  if (step.in_category_to) await store.takeCategoryBack(client, budgetId, ids[1], step.in_category_to);
  await transferStore.clearCategoryOfOnBudgetTransfers(client, budgetId, ids);
  await applyMergesToRows(client, budgetId, ids);
  await applyBalanceDeltas(client, budgetId, restored.flatMap((row) => deriveDeltas(null, row)));
  return true;
}

/** Say the two are not the same money: the pair is hidden from the list. For a double transfer the two are its money-out rows. */
export async function dismissDuplicate(
  client: PoolClient,
  budgetId: string,
  input: { reconciliationId: string; bankTransactionId: string },
): Promise<{ step_id: string }> {
  await lockBudgetImportWrites(client, [budgetId], 'exclusive');
  const { reconciliationId, bankTransactionId } = input;
  const otherTransactionId =
    (await loadDouble(client, budgetId, reconciliationId, bankTransactionId))?.hand.inn.id ??
    (await loadPair(client, budgetId, reconciliationId, bankTransactionId)).reconciliation.transfer_transaction_id;
  const existing = await store.liveDismissStepId(client, budgetId, reconciliationId, bankTransactionId);
  if (existing) return { step_id: existing };
  const stepId = await store.insertDuplicateStep(client, budgetId, {
    kind: 'dismiss',
    reconciliationId,
    bankTransactionId,
    otherTransactionId,
    snapshot: null,
  });
  return { step_id: stepId };
}

/** Give a row these marks in the order the person made them, so that taking "not a transfer" back gives the one before. */
async function setMarks(client: Queryable, budgetId: string, id: string, ...marks: (string | null)[]): Promise<void> {
  for (const mark of new Set(marks)) await transferStore.setTransferMarks(client, budgetId, [id], mark as StoredTransferMark | null);
}

/**
 * What undo puts back, with what happened to the rows since the keep. The rows' own categories count, not the recorded ones: moving a
 * category into another one changes the rows, also deleted ones. A recorded one is only for a row that lost its category to the
 * keep, and one deleted since does not come back (budget-diwi).
 */
async function withChangesSince(
  client: Queryable,
  budgetId: string,
  snapshot: store.KeepSnapshot,
  now: { r: store.DuplicateTxnSql | undefined; k: store.DuplicateTxnSql; o: store.DuplicateTxnSql | null | undefined },
): Promise<store.KeepSnapshot> {
  const { r, k, o } = now;
  const { reconciliation, bank, other } = snapshot;
  const live = async (categoryId: string | null | undefined) => (categoryId && (await liveCategoryInBudget(client, categoryId, budgetId)) ? categoryId : null);
  const payee = reconciliation.payee_id && (await getPayeeRow(client, budgetId, reconciliation.payee_id));
  return {
    ...snapshot,
    // The other account was deleted: its transfer payee is gone, and the bank row moved to a plain one.
    reconciliation: {
      ...reconciliation,
      payee_id: payee && payee.deleted ? k.payee_id : reconciliation.payee_id,
      category_id: await live(r?.category_id),
    },
    // Next to an account outside the budget the bank row has a category, which the person may have changed.
    bank: { ...bank, category_id: bank.category_id === null && k.category_id === r?.category_id ? null : await live(k.category_id ?? bank.category_id) },
    other: other && { ...other, category_id: await live(o?.category_id ?? other.category_id) },
  };
}

/** `changed`: a row was edited, deleted, linked or unlinked since, so there is nothing safe to put back. */
export interface UndoResult {
  undone: boolean;
  reason: 'already_undone' | 'changed' | null;
}

/** Take back a keep (restore the rows and the link) or a dismissal (show the pair again). */
export async function undoDuplicate(
  client: PoolClient,
  budgetId: string,
  stepId: string,
): Promise<UndoResult> {
  await lockBudgetImportWrites(client, [budgetId], 'exclusive');
  const step = await store.getDuplicateStep(client, budgetId, stepId, true);
  if (!step) throw new HttpError(404, 'duplicate step not found');
  if (step.undone) return { undone: false, reason: 'already_undone' };
  if (step.kind === 'dismiss') {
    await store.markDuplicateStepUndone(client, budgetId, stepId);
    return { undone: true, reason: null };
  }
  if (step.kind === 'keep_pair') {
    if (!(await undoKeepBankTransfer(client, budgetId, step))) return { undone: false, reason: 'changed' };
    await store.markDuplicateStepUndone(client, budgetId, stepId);
    return { undone: true, reason: null };
  }
  const snapshot = step.snapshot as store.KeepSnapshot;
  const k = await store.getDuplicateTransaction(client, budgetId, snapshot.bank.id, true);
  const o = snapshot.other && (await store.getDuplicateTransaction(client, budgetId, snapshot.other.id, true));
  const r = await store.getDuplicateTransaction(client, budgetId, snapshot.reconciliation.id);
  if (
    !k ||
    k.deleted ||
    k.upcoming ||
    (snapshot.other
      ? !o || o.deleted || o.upcoming || k.transfer_transaction_id !== o.id || o.transfer_transaction_id !== k.id ||
        // Edited or moved since: it would no longer be the other side of the row that comes back.
        o.account_id !== snapshot.other.account_id || Number(o.amount) !== -Number(snapshot.reconciliation.amount)
      : k.transfer_transaction_id !== null || k.transfer_account_id !== snapshot.reconciliation.transfer_account_id) ||
    (r && !r.deleted)
  ) {
    return { undone: false, reason: 'changed' };
  }
  await transferStore.deleteTransferLinks(client, budgetId, [k.id, ...(o ? [o.id] : []), snapshot.reconciliation.id]);
  for (const link of snapshot.links) await transferStore.insertTransferLink(client, budgetId, link);
  await store.restoreKeepRows(client, budgetId, await withChangesSince(client, budgetId, snapshot, { r, k, o }));
  // An account that came into the budget since: a transfer inside it has no category.
  await transferStore.clearCategoryOfOnBudgetTransfers(client, budgetId, [snapshot.reconciliation.id, ...(o ? [o.id] : [])]);
  await store.clearTakenOver(client, snapshot.bank.id, step);
  await applyMergesToRows(client, budgetId, [snapshot.bank.id]);
  await applyBalanceDeltas(
    client,
    budgetId,
    deriveDeltas(null, {
      account_id: snapshot.reconciliation.account_id,
      amount: snapshot.reconciliation.amount,
      cleared: snapshot.reconciliation.cleared,
    }),
  );
  await setMarks(client, budgetId, snapshot.bank.id, null, snapshot.bank.mark_before ?? null, snapshot.bank.mark);
  if (snapshot.bank.hint !== null) {
    await transferStore.setTransferHint(client, budgetId, snapshot.bank.id, snapshot.bank.hint);
  }
  if (snapshot.bank.shadow_blocked !== null) {
    await setImportShadowsBlocked(client, [snapshot.bank.id], snapshot.bank.shadow_blocked);
  }
  await store.markDuplicateStepUndone(client, budgetId, stepId);
  return { undone: true, reason: null };
}
