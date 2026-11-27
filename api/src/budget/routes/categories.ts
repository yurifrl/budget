import { pool, withTransaction } from '../../core/db';
import { implement } from '../../core/operation';
import { HttpError } from '../../core/validate';
import {
  categoriesCreate,
  categoriesDelete,
  categoriesList,
  categoriesRename,
  categoriesReorder,
  categoriesSetAccount,
  categoriesSetHidden,
  categoriesSetGroupPerson,
  categoriesSetNotes,
  categoriesSetPerson,
  categoriesSetTarget,
} from '@shared/contracts/budget';
import { normalizeBundles } from '../domain/bundles';
import { goalColumns } from '../domain/category-goals';
import { isBudgetMember } from '../ownership';
import { budgetRouter } from '../router';
import * as accountsStore from '../store/accounts';
import * as categoriesStore from '../store/categories';

/** 400 unless `userId` (non-null) is a member of the budget. */
async function assertMemberOrShared(budgetId: string, userId: string | null | undefined): Promise<void> {
  if (userId == null) return;
  if (!(await isBudgetMember(budgetId, userId))) {
    throw new HttpError(400, 'user_id is not a member of this budget', 'member_not_in_budget');
  }
}

/** 404 unless `accountId` (non-null) is a live account of the budget. */
async function assertAccountInBudget(budgetId: string, accountId: string | null | undefined): Promise<void> {
  if (accountId == null) return;
  if (!(await accountsStore.liveAccountInBudget(pool, accountId, budgetId))) {
    throw new HttpError(404, 'account not found in budget');
  }
}

export const operations = [
  implement(categoriesList, async (_c, { budget_id, include_deleted }) =>
    categoriesStore.listCategories(pool, budget_id, include_deleted === 'true'),
  ),

  implement(categoriesCreate, async (_c, { budget_id, group_id, name, sort_order, user_id, account_id }) => {
    // The group must belong to this budget; otherwise the insert would silently
    // create a cross-budget category.
    if (!(await categoriesStore.groupInBudget(pool, group_id, budget_id))) {
      throw new HttpError(404, 'category group not found in budget');
    }
    await assertMemberOrShared(budget_id, user_id);
    await assertAccountInBudget(budget_id, account_id);
    return categoriesStore.insertCategory(pool, {
      budgetId: budget_id,
      groupId: group_id,
      name,
      sortOrder: sort_order,
      userId: user_id ?? null,
      accountId: account_id ?? null,
    });
  }),

  implement(categoriesSetPerson, async (_c, { id, budget_id, user_id }) => {
    await assertMemberOrShared(budget_id, user_id);
    if (!(await categoriesStore.setCategoryPerson(pool, id, budget_id, user_id))) throw new HttpError(404, 'category not found');
  }),

  implement(categoriesSetGroupPerson, async (_c, { budget_id, group_id, user_id }) => {
    await assertMemberOrShared(budget_id, user_id);
    if (!(await categoriesStore.groupInBudget(pool, group_id, budget_id))) {
      throw new HttpError(404, 'category group not found in budget');
    }
    await categoriesStore.setGroupCategoriesPerson(pool, group_id, budget_id, user_id);
  }),

  implement(categoriesSetAccount, async (_c, { id, budget_id, account_id }) => {
    await assertAccountInBudget(budget_id, account_id);
    if (!(await categoriesStore.setCategoryAccount(pool, id, budget_id, account_id))) {
      throw new HttpError(404, 'category not found');
    }
  }),

  implement(categoriesSetNotes, async (_c, { id, budget_id, notes }) => {
    if (!(await categoriesStore.setCategoryNote(pool, id, budget_id, notes ?? null))) throw new HttpError(404, 'category not found');
  }),

  implement(categoriesRename, async (_c, { id, budget_id, name }) => {
    if (!(await categoriesStore.renameCategory(pool, id, budget_id, name))) throw new HttpError(404, 'category not found');
  }),

  implement(categoriesSetTarget, async (_c, { id, budget_id, target }) => {
    if (!(await categoriesStore.setCategoryGoal(pool, id, budget_id, goalColumns(target)))) {
      throw new HttpError(404, 'category not found');
    }
  }),

  // Bulk-reorder categories (plan-grid drag): one UPDATE per move in a single
  // transaction; every id must belong to this budget or nothing is written.
  implement(categoriesReorder, async (_c, { budget_id, moves }) => {
    return withTransaction(pool, async (client) => {
      let updated = 0;
      for (const move of moves) {
        // The target group must belong to this budget, like on create.
        if (!(await categoriesStore.groupInBudget(client, move.group_id, budget_id))) {
          throw new HttpError(404, 'category group not found in budget');
        }
        updated += await categoriesStore.moveCategory(client, budget_id, move);
      }
      if (updated !== moves.length) throw new HttpError(404, 'category not found');
      // A category moved to another group leaves its bundle (bundles stay within one group).
      await normalizeBundles(client, budget_id);
    });
  }),

  implement(categoriesSetHidden, async (_c, { id, budget_id, hidden }) => {
    if (!(await categoriesStore.setCategoryHidden(pool, id, budget_id, hidden))) throw new HttpError(404, 'category not found');
  }),

  /**
   * YNAB's three-case delete (docs/ynab-plan-parity.md §2): nothing assigned and
   * no activity goes at once; money alone returns to Ready to Assign; anything
   * still named by a row needs a destination, and then every row and the
   * assigned money move there so nothing is left uncategorized. A category
   * already deleted may be emptied the same way (the Plan's "Deleted
   * categories" repair) — the one case where the delete itself is a no-op.
   */
  implement(categoriesDelete, async (_c, { id, budget_id, destination_id }) => {
    await withTransaction(pool, async (client) => {
      const state = await categoriesStore.categoryDeleteState(client, id, budget_id);
      if (!state) throw new HttpError(404, 'category not found');
      if (state.payment) {
        throw new HttpError(
          409,
          'a card payment category cannot be deleted; hide it instead',
          'payment_category_not_deletable',
        );
      }
      if (destination_id) {
        if (destination_id === id) {
          throw new HttpError(400, 'a category cannot receive its own contents', 'invalid_destination_category');
        }
        // The destination is a categorization target, so it obeys the rule an
        // accepted suggestion does: live, visible, and not a card's payment row.
        if ((await categoriesStore.categoryAssignability(client, destination_id, budget_id)) !== 'ok') {
          throw new HttpError(400, 'destination category not assignable', 'invalid_destination_category');
        }
        await categoriesStore.moveCategoryContents(client, budget_id, id, destination_id);
        await categoriesStore.moveCategoryAssignments(client, budget_id, id, destination_id);
        await categoriesStore.moveCategoryNotes(client, budget_id, id, destination_id);
      } else if ((await categoriesStore.liveCategoryRows(client, id, budget_id)) > 0) {
        throw new HttpError(
          409,
          'this category still has activity; choose the category its rows should move to',
          'category_needs_destination',
        );
      } else {
        await categoriesStore.dropCategoryAssignments(client, budget_id, id);
      }
      await categoriesStore.dropCategoryConfig(client, budget_id, id);
      if (!state.deleted && !(await categoriesStore.softDeleteCategory(client, id, budget_id))) {
        throw new HttpError(404, 'category not found');
      }
      await normalizeBundles(client, budget_id);
    });
  }),
];

export default budgetRouter('/categories', operations);
