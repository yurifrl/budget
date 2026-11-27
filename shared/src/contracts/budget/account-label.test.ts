/**
 * Contract shape of the plan account label: the two set operations take one
 * account (or null to clear), the create takes it on the row, and the read rows
 * and the backup payload carry it.
 */

import { describe, expect, test } from 'bun:test';

import { categoriesCreate, categoriesList, categoriesSetAccount } from './categories';
import { groupsSetAccount } from './groups';
import { categoryRowSchema, groupRowSchema } from './outputs';
import { budgetRestore } from './budget-restore';
import { upgradeRestorePayload } from './schemas';

const budget_id = crypto.randomUUID();
const id = crypto.randomUUID();
const account_id = crypto.randomUUID();

describe('account label contracts', () => {
  test('set operations take an account or null, omit means clear is not implicit', () => {
    for (const op of [categoriesSetAccount, groupsSetAccount]) {
      expect(op.input.safeParse({ id, budget_id, account_id }).success).toBe(true);
      expect(op.input.safeParse({ id, budget_id, account_id: null }).success).toBe(true);
      expect(op.input.safeParse({ id, budget_id }).success).toBe(false);
      expect(op.input.safeParse({ id, budget_id, account_id: 'nope' }).success).toBe(false);
      expect(op.output!.safeParse(null).success).toBe(true);
    }
  });

  test('set_* are PATCH writes on the row they label', () => {
    expect(categoriesSetAccount.method).toBe('PATCH');
    expect(categoriesSetAccount.path).toBe('/categories/:id/account');
    expect(groupsSetAccount.method).toBe('PATCH');
    expect(groupsSetAccount.path).toBe('/groups/:id/account');
  });

  test('create accepts an optional account label', () => {
    const base = { budget_id, group_id: id, name: 'Groceries', sort_order: 0 };
    expect(categoriesCreate.input.safeParse(base).success).toBe(true);
    expect(categoriesCreate.input.safeParse({ ...base, account_id }).success).toBe(true);
    expect(categoriesCreate.input.safeParse({ ...base, account_id: null }).success).toBe(true);
  });

  test('read rows carry account_id as nullable', () => {
    const group = { id, name: 'Bills', sort_order: 0, is_credit_card_payments: false, hidden: false, internal: false, deleted: false };
    expect(groupRowSchema.safeParse({ ...group, account_id: null }).success).toBe(true);
    expect(groupRowSchema.safeParse({ ...group, account_id }).success).toBe(true);
    // Required-but-nullable: a read says "no label" explicitly, so a client
    // never has to guess between "absent" and "cleared".
    expect(groupRowSchema.safeParse(group).success).toBe(false);

    const cat = {
      id,
      group_id: id,
      name: 'Rent',
      sort_order: 0,
      note: null,
      hidden: false,
      internal: false,
      deleted: false,
      goal_type: null,
      goal_needs_whole_amount: null,
      goal_day: null,
      goal_cadence: null,
      goal_cadence_frequency: null,
      goal_creation_month: null,
      goal_target: null,
      goal_target_date: null,
      goal_snoozed_at: null,
      user_id: null,
    };
    expect(categoryRowSchema.safeParse({ ...cat, account_id: null }).success).toBe(true);
    expect(categoryRowSchema.safeParse({ ...cat, account_id }).success).toBe(true);
    expect(categoryRowSchema.safeParse(cat).success).toBe(false);
    expect(categoriesList.output).toBeDefined();
  });

  test('backup payload accepts the label and keeps older backups valid', () => {
    const base = {
      budget_id,
      groups: ['Bills'],
      categories: [{ groupIndex: 0, name: 'Rent' }],
      accounts: [{ name: 'Checking' }],
      transactions: [],
      assignments: [],
    };
    expect(budgetRestore.input.safeParse(base).success).toBe(true);
    expect(budgetRestore.input.safeParse({ ...base, groupAccounts: [0] }).success).toBe(true);
    expect(
      budgetRestore.input.safeParse({ ...base, groupAccounts: [null], categories: [{ groupIndex: 0, name: 'Rent', accountIndex: null }] })
        .success,
    ).toBe(true);
    expect(budgetRestore.input.safeParse({ ...base, groupAccounts: [5], categories: [{ groupIndex: 0, name: 'x', accountIndex: 1 }] }).success).toBe(
      true,
    );
    // The upgrade pass keeps the labels it was given.
    expect(upgradeRestorePayload({ ...base, groupAccounts: [0] }).groupAccounts).toEqual([0]);
  });
});
