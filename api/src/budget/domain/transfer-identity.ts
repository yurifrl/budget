/**
 * Approving transfers matched by identity (budget-lm1z): the pairs of one kind the person saw, as ONE step the person can take
 * back (`undoAssignment`). Only two rows that exist are linked, by the same path as a person's own link: the approval never
 * reaches the code that creates a missing other side.
 */
import type { PoolClient } from 'pg';

import { HttpError } from '../../core/validate';
import { lockLiveTransactionsForAnswer } from '../store/transactions';
import { lockBudgetImportWrites } from '../store/rename-apply';
import * as store from '../store/transfers';
import type { IdentityKind } from './identity-matcher';
import { identityPairs, linkByUser } from './transfer-links';

export interface ApproveInput {
  kind: IdentityKind;
  /** The pairs the person saw as sure matches of this kind; with `choice`, the one they picked. */
  pairs: readonly { transaction_id: string; counterpart_id: string }[];
  /** The pick for one entry that is to choose. */
  choice?: boolean;
}

const changed = () =>
  new HttpError(409, 'The suggestions changed since they were read. Read them again.', 'transfer_suggestions_changed');

/** Call inside a transaction with a lock timeout. */
export async function approveIdentityMatches(client: PoolClient, budgetId: string, input: ApproveInput): Promise<{ assignment_id: string; approved: number }> {
  if (input.choice && input.pairs.length !== 1) throw new HttpError(400, 'a choice is one pair', 'invalid_input');
  await lockBudgetImportWrites(client, [budgetId], 'exclusive');
  const rowIds = [...new Set(input.pairs.flatMap((p) => [p.transaction_id, p.counterpart_id]))];
  if ((await store.liveTransactionIdsInBudget(client, budgetId, rowIds)).size !== rowIds.length) throw new HttpError(404, 'transaction not found');
  if (rowIds.length !== input.pairs.length * 2) throw new HttpError(400, 'a row is listed twice', 'invalid_input');
  // The rows are locked, then the suggestions are read: an edit in the register that ran meanwhile is seen, and one that comes
  // now waits. Every pair must be offered as the person saw it, so nothing they did not see is approved.
  await lockLiveTransactionsForAnswer(client, budgetId, rowIds);
  const key = (a: string, b: string) => [a, b].sort().join('|');
  const offered = new Map((await identityPairs(client, budgetId)).map((p) => [key(p.outId, p.inId), p]));
  const pairs = input.pairs.map(({ transaction_id, counterpart_id }) => {
    const pair = offered.get(key(transaction_id, counterpart_id));
    if (!pair || pair.kind !== input.kind || pair.sure === Boolean(input.choice)) throw changed();
    return pair;
  });

  const before = await store.getMarksAndHints(client, budgetId, rowIds);
  await linkByUser(client, budgetId, pairs.map((p) => ({ transaction_id: p.outId, counterpart_id: p.inId })), false);
  const accounts = new Set(pairs.map((p) => p.toAccountId));
  const assignmentId = await store.insertAssignment(
    client,
    budgetId,
    {
      accountId: accounts.size === 1 ? [...accounts][0]! : null,
      ruleId: null,
      ruleCreated: false,
      identityKind: input.kind,
    },
    pairs.map((p) => ({
      transactionId: p.outId,
      prevMark: before.get(p.outId)?.mark ?? null,
      prevHint: before.get(p.outId)?.hint ?? null,
      prevCounterpartHint: before.get(p.inId)?.hint ?? null,
    })),
  );
  return { assignment_id: assignmentId, approved: pairs.length };
}
