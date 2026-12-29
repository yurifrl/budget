/**
 * Transfers between own accounts (budget-mit6): suggestions, person-made
 * links, assignments of a source to an account (budget-dldp) and their undo,
 * unlink (Undo) and "not a transfer" decisions.
 * Rules live in domain/transfer-matcher.ts, SQL in store/transfers.ts.
 */
import { pool, withTransaction } from '../../core/db';
import { implement } from '../../core/operation';
import { HttpError } from '../../core/validate';
import {
  transferSuggestionsList,
  transfersAssign,
  transfersAssignmentsList,
  transfersAssignmentUndo,
  transfersCreatePeers,
  transfersIdentityApprove,
  transfersLink,
  transfersMark,
  transfersPayeesList,
  transfersUnlink,
} from '@shared/contracts/budget';
import { assignTransfers, listAssignments, undoAssignment } from '../domain/transfer-assign';
import { createTransferPeers } from '../domain/payee-answer';
import { approveIdentityMatches } from '../domain/transfer-identity';
import {
  linkByUser,
  listTransferPayeeGroups,
  listTransferSuggestions,
  markTransfers,
  unlinkTransfers,
} from '../domain/transfer-links';
import { withApplyLockTimeout } from '../store/rename-apply';
import { budgetRouter } from '../router';
import { findAccountInBudget } from '../store/accounts';

/** An assignment or its undo that could not get the budget's import lock in time: 409, try again. */
const syncRunning = () => new HttpError(409, 'A bank sync is running for this budget. Try again in a moment.', 'bank_sync_running');

export const operations = [
  implement(transferSuggestionsList, async (_c, { budget_id, account_id }) => {
    if (account_id && !(await findAccountInBudget(pool, account_id, budget_id))) throw new HttpError(404, 'account not found');
    return listTransferSuggestions(pool, budget_id, account_id);
  }),

  implement(transfersLink, (_c, { budget_id, links, remember_payee }) =>
    withTransaction(pool, (client) => linkByUser(client, budget_id, links, remember_payee ?? false)),
  ),

  implement(transfersAssign, (_c, { budget_id, account_id, rows, rule }) =>
    withTransaction(pool, (client) =>
      withApplyLockTimeout(client, () => assignTransfers(client, budget_id, { accountId: account_id, rows, rule: rule ?? null }), syncRunning),
    ),
  ),

  implement(transfersIdentityApprove, (_c, { budget_id, pairs, kind, account_id, expected }) =>
    withTransaction(pool, (client) =>
      withApplyLockTimeout(client, () => approveIdentityMatches(client, budget_id, { pairs, kind, accountId: account_id, expected }), syncRunning),
    ),
  ),

  implement(transfersPayeesList, async (_c, { budget_id }) => listTransferPayeeGroups(pool, budget_id)),

  implement(transfersCreatePeers, (_c, { budget_id, payee_id, account_id, transaction_ids }) =>
    withTransaction(pool, (client) =>
      withApplyLockTimeout(
        client,
        () => createTransferPeers(client, budget_id, { payeeId: payee_id, accountId: account_id, transactionIds: transaction_ids }),
        syncRunning,
      ),
    ),
  ),

  implement(transfersAssignmentsList, async (_c, { budget_id, account_id }) => {
    if (account_id && !(await findAccountInBudget(pool, account_id, budget_id))) throw new HttpError(404, 'account not found');
    return listAssignments(pool, budget_id, account_id ?? null);
  }),

  implement(transfersAssignmentUndo, (_c, { budget_id, assignment_id }) =>
    withTransaction(pool, (client) => withApplyLockTimeout(client, () => undoAssignment(client, budget_id, assignment_id), syncRunning)),
  ),

  implement(transfersUnlink, async (_c, { budget_id, transaction_ids }) => ({
    unlinked: await withTransaction(pool, (client) => unlinkTransfers(client, budget_id, transaction_ids)),
  })),

  implement(transfersMark, async (_c, { budget_id, transaction_ids, state }) => ({
    updated: await withTransaction(pool, (client) => markTransfers(client, budget_id, transaction_ids, state)),
  })),
];

export default budgetRouter('/transfers', operations);
