import { pool, withTransaction } from '../../core/db';
import { implement } from '../../core/operation';
import { HttpError } from '../../core/validate';
import { normalizeBundles } from '../domain/bundles';
import { groupsCreate, groupsDelete, groupsList, groupsRename, groupsSetAccount } from '@shared/contracts/budget';
import { budgetRouter } from '../router';
import * as accountsStore from '../store/accounts';
import {
  firstOrdinaryGroup,
  groupDeleteRefusal,
  insertGroupLast,
  listGroups,
  renameGroup,
  setGroupAccount,
  tombstoneGroup,
  tombstoneGroupCategories,
} from '../store/groups';

export const operations = [
  implement(groupsList, async (_c, { budget_id }) => listGroups(pool, budget_id)),

  implement(groupsCreate, async (_c, { budget_id, name, only_if_none }) => {
    // Sort after the last existing group; the client never needs to compute it.
    if (!only_if_none) return insertGroupLast(pool, budget_id, name);
    // Two devices can ask at once: the second waits here, then finds the first one's group.
    return withTransaction(pool, async (client) => {
      await accountsStore.lockBudgetRow(client, budget_id);
      return (await firstOrdinaryGroup(client, budget_id)) ?? insertGroupLast(client, budget_id, name);
    });
  }),

  implement(groupsRename, async (_c, { id, budget_id, name }) => {
    if (!(await renameGroup(pool, id, budget_id, name))) throw new HttpError(404, 'category group not found');
  }),

  implement(groupsSetAccount, async (_c, { id, budget_id, account_id }) => {
    // A non-null label must name a live account of this budget: a cross-budget
    // id would label the group with an account the plan cannot filter by.
    if (
      account_id != null &&
      !(await accountsStore.liveAccountInBudget(pool, account_id, budget_id))
    ) {
      throw new HttpError(404, 'account not found in budget');
    }
    if (!(await setGroupAccount(pool, id, budget_id, account_id))) throw new HttpError(404, 'category group not found');
  }),

  implement(groupsDelete, async (_c, { id, budget_id }) => {
    // The credit card payments group is hidden, never deleted: tombstoning it
    // would tombstone the categories that carry the cards' money (budget-vyk0).
    const refusal = await groupDeleteRefusal(pool, id, budget_id);
    if (refusal === 'not_found') throw new HttpError(404, 'category group not found');
    if (refusal === 'payment') {
      throw new HttpError(409, 'the credit card payments group cannot be deleted; hide it instead', 'payment_group_not_deletable');
    }
    if (!(await tombstoneGroup(pool, id, budget_id))) throw new HttpError(404, 'category group not found');
    // YNAB semantics: deleting a group removes the whole group — tombstone its
    // live categories too (soft deletes keep assignment/transaction history).
    await tombstoneGroupCategories(pool, id, budget_id);
    await normalizeBundles(pool, budget_id);
  }),
];

export default budgetRouter('/groups', operations);
