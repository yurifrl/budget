/**
 * Approving transfers matched by identity (budget-lm1z): one suggestion, or all of one kind, as ONE step the person can take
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
  /** The suggestions to approve, each with the row chosen. */
  pairs?: readonly { transaction_id: string; counterpart_id: string }[];
  /** Or every sure suggestion of a kind, narrowed to the account the money went to. */
  kind?: IdentityKind;
  accountId?: string;
  /** How many suggestions the person was shown. */
  expected?: number;
}

const changed = () =>
  new HttpError(409, 'The suggestions changed since they were read. Read them again.', 'transfer_suggestions_changed');

/** Call inside a transaction with a lock timeout. */
export async function approveIdentityMatches(client: PoolClient, budgetId: string, input: ApproveInput): Promise<{ assignment_id: string; approved: number }> {
  if ((input.pairs === undefined) === (input.kind === undefined)) throw new HttpError(400, 'give exactly one of pairs or kind', 'invalid_input');
  if (input.pairs && input.accountId !== undefined) throw new HttpError(400, 'account_id goes with kind', 'invalid_input');
  await lockBudgetImportWrites(client, [budgetId], 'exclusive');
  const named = [...new Set((input.pairs ?? []).flatMap((p) => [p.transaction_id, p.counterpart_id]))];
  if ((await store.liveTransactionIdsInBudget(client, budgetId, named)).size !== named.length) throw new HttpError(404, 'transaction not found');
  if (input.accountId !== undefined && !(await store.getTransferAccount(client, budgetId, input.accountId))) throw new HttpError(404, 'account not found');

  const choose = async () => {
    const offered = await identityPairs(client, budgetId);
    if (!input.pairs) return offered.filter((p) => p.sure && p.kind === input.kind && (input.accountId === undefined || p.toAccountId === input.accountId));
    return input.pairs.map(({ transaction_id: a, counterpart_id: b }) => {
      const pair = offered.find((p) => (p.outId === a && p.inId === b) || (p.outId === b && p.inId === a));
      if (!pair) throw changed();
      return pair;
    });
  };
  // The rows are locked, then read again: an edit in the register that ran meanwhile is seen, and one that comes now waits.
  const rowIds = (await choose()).flatMap((p) => [p.outId, p.inId]);
  await lockLiveTransactionsForAnswer(client, budgetId, rowIds);
  const locked = new Set(rowIds);
  const pairs = (await choose()).filter((p) => locked.has(p.outId) && locked.has(p.inId));
  if (pairs.length === 0 || (input.expected !== undefined && pairs.length !== input.expected)) throw changed();

  const before = await store.getMarksAndHints(client, budgetId, rowIds);
  await linkByUser(client, budgetId, pairs.map((p) => ({ transaction_id: p.outId, counterpart_id: p.inId })), false);
  const kinds = new Set(pairs.map((p) => p.kind));
  const accounts = new Set(pairs.map((p) => p.toAccountId));
  const assignmentId = await store.insertAssignment(
    client,
    budgetId,
    {
      accountId: accounts.size === 1 ? [...accounts][0]! : null,
      ruleId: null,
      ruleCreated: false,
      identityKind: kinds.size === 1 ? [...kinds][0]! : 'mixed',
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
