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
  transfersAnswerRows,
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
import { answerCardRows, createTransferPeers } from '../domain/payee-answer';
import { approveIdentityMatches } from '../domain/transfer-identity';
import {
  linkByUser,
  listTransferPayeeGroups,
  listTransferSuggestions,
  markTransfers,
  unlinkTransfers,
} from '../domain/transfer-links';
import { syncRunning, withApplyLockTimeout, withImportLock } from '../store/rename-apply';
import { budgetRouter } from '../router';
import { findAccountInBudget } from '../store/accounts';

export const operations = [
  implement(transferSuggestionsList, async (_c, { budget_id, account_id }) => {
    if (account_id && !(await findAccountInBudget(pool, account_id, budget_id))) throw new HttpError(404, 'account not found');
    return listTransferSuggestions(pool, budget_id, account_id);
  }),

  implement(transfersLink, (_c, { budget_id, links, remember_payee }) =>
    withImportLock(pool, budget_id, (client) => linkByUser(client, budget_id, links, remember_payee ?? false)),
  ),

  implement(transfersAssign, (_c, { budget_id, account_id, rows, rule }) =>
    withTransaction(pool, (client) =>
      withApplyLockTimeout(client, () => assignTransfers(client, budget_id, { accountId: account_id, rows, rule: rule ?? null }), syncRunning),
    ),
  ),

  implement(transfersIdentityApprove, (_c, { budget_id, kind, pairs, choice }) =>
    withTransaction(pool, (client) =>
      withApplyLockTimeout(client, () => approveIdentityMatches(client, budget_id, { kind, pairs, choice }), syncRunning),
    ),
  ),

  implement(transfersPayeesList, async (_c, { budget_id }) => listTransferPayeeGroups(pool, budget_id)),

  implement(transfersAnswerRows, (_c, { budget_id, transaction_ids }) =>
    withTransaction(pool, (client) => withApplyLockTimeout(client, () => answerCardRows(client, budget_id, transaction_ids), syncRunning)),
  ),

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
    unlinked: await withImportLock(pool, budget_id, (client) => unlinkTransfers(client, budget_id, transaction_ids)),
  })),

  implement(transfersMark, async (_c, { budget_id, transaction_ids, state }) => ({
    updated: await withTransaction(pool, (client) => markTransfers(client, budget_id, transaction_ids, state)),
  })),
];

export default budgetRouter('/transfers', operations);
