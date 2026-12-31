import { z } from '../../zod';

import { defineOperation, EXPOSE_ALL } from '../../operation-contract';
import { accountLabelSchema, budgetId, nameSchema, idSchema } from './schemas';
import { groupRowSchema, noContent } from './outputs';

export const groupsList = defineOperation({
  name: 'budget_groups_list',
  description: 'List category groups of a budget, in display order.',
  input: z.object({ budget_id: budgetId }),
  output: z.array(groupRowSchema),
  method: 'GET',
  path: '/groups',
  kind: 'read',
  expose: EXPOSE_ALL,
});

export const groupsCreate = defineOperation({
  name: 'budget_groups_create',
  description: 'Create a category group, sorted after the existing ones. With `only_if_none`, a budget that already has a group of its own (any but Credit Card Payments) gets no new one: the first of them is returned.',
  input: z.object({ budget_id: budgetId, name: nameSchema, only_if_none: z.boolean().optional() }),
  output: groupRowSchema,
  method: 'POST',
  path: '/groups',
  kind: 'write',
  expose: EXPOSE_ALL,
});

export const groupsRename = defineOperation({
  name: 'budget_groups_rename',
  description: 'Rename a category group.',
  input: z.object({ id: idSchema, budget_id: budgetId, name: nameSchema }),
  output: noContent,
  method: 'PATCH',
  path: '/groups/:id/name',
  query: ['budget_id'],
  kind: 'write',
  expose: EXPOSE_ALL,
});

export const groupsSetAccount = defineOperation({
  name: 'budget_groups_set_account',
  description:
    "Set the account label of a category group (account_id, one account of this budget), or null to clear it. Categories without an own label inherit it.",
  input: z.object({ id: idSchema, budget_id: budgetId, account_id: accountLabelSchema }),
  output: noContent,
  method: 'PATCH',
  path: '/groups/:id/account',
  query: ['budget_id'],
  kind: 'write',
  expose: EXPOSE_ALL,
});

export const groupsDelete = defineOperation({
  name: 'budget_groups_delete',
  description: 'Delete a category group and its categories (soft delete; history is kept).',
  input: z.object({ id: idSchema, budget_id: budgetId }),
  output: noContent,
  method: 'DELETE',
  path: '/groups/:id',
  query: ['budget_id'],
  kind: 'destructive',
  expose: EXPOSE_ALL,
});
