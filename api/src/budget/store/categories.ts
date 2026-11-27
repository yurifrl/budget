/**
 * Budget store: categories. SQL only; every function takes a Queryable.
 */
import type { Queryable } from '../../core/db';
import { isCardPaymentsGroup } from './accounts';

/** Does the category exist in this budget (any state)? */
export async function categoryInBudget(db: Queryable, categoryId: string, budgetId: string): Promise<boolean> {
  const catCheck = await db.query('SELECT 1 FROM categories WHERE id = $1 AND budget_id = $2', [categoryId, budgetId]);
  return catCheck.rowCount !== 0;
}

/** Why a category may not be named by a categorization: missing, or not assignable. */
export type CategoryAssignability = 'ok' | 'not_in_budget' | 'not_assignable';

/**
 * May a categorization name this category? `not_in_budget` covers a missing,
 * deleted or foreign-budget row; `not_assignable` covers a live row that is
 * hidden/internal or in a hidden/internal/credit-card-payment group (the card
 * setup writes those). This is the rule accept enforces; categoryInBudget
 * above is deliberately more permissive because the register may keep old
 * values.
 */
export async function categoryAssignability(
  db: Queryable,
  categoryId: string,
  budgetId: string,
): Promise<CategoryAssignability> {
  const { rows } = await db.query<{
    deleted: boolean;
    hidden: boolean;
    internal: boolean;
    group_deleted: boolean;
    group_hidden: boolean;
    group_credit_card: boolean;
    group_internal: boolean;
  }>(
    `select c.deleted, c.hidden, c.internal,
            g.deleted as group_deleted, g.hidden as group_hidden,
            g.is_credit_card_payments as group_credit_card, g.internal as group_internal
       from public.categories c
       join public.category_groups g on g.id = c.group_id and g.budget_id = c.budget_id
      where c.id = $1 and c.budget_id = $2`,
    [categoryId, budgetId],
  );
  const row = rows[0];
  if (!row || row.deleted) return 'not_in_budget';
  if (row.hidden || row.internal || row.group_deleted || row.group_hidden || row.group_credit_card || row.group_internal) {
    return 'not_assignable';
  }
  return 'ok';
}

/**
 * The budget's categories in display order. `includeDeleted` adds the soft-
 * deleted rows (flagged `deleted`), which the Plan needs: a deleted payment
 * category still owns its card's money (budget-vyk0).
 */
export async function listCategories(db: Queryable, budgetId: string, includeDeleted = false) {
  const result = await db.query('SELECT * FROM categories WHERE budget_id = $1 AND ($2 OR deleted = false) ORDER BY sort_order', [
    budgetId,
    includeDeleted,
  ]);
  return result.rows;
}

/** Does the category group exist in this budget (any state)? */
export async function groupInBudget(db: Queryable, groupId: string, budgetId: string): Promise<boolean> {
  const groupCheck = await db.query('SELECT 1 FROM category_groups WHERE id = $1 AND budget_id = $2', [groupId, budgetId]);
  return groupCheck.rowCount !== 0;
}

export async function insertCategory(
  db: Queryable,
  c: { budgetId: string; groupId: string; name: string; sortOrder: number; userId: string | null; accountId: string | null },
) {
  const result = await db.query(
    'INSERT INTO categories (budget_id, group_id, name, sort_order, user_id, account_id) VALUES ($1, $2, $3, $4, $5, $6) RETURNING *',
    [c.budgetId, c.groupId, c.name, c.sortOrder, c.userId, c.accountId],
  );
  return result.rows[0];
}

export async function setCategoryPerson(db: Queryable, id: string, budgetId: string, userId: string | null): Promise<boolean> {
  const result = await db.query('UPDATE categories SET user_id = $1 WHERE id = $2 AND budget_id = $3 AND deleted = false', [
    userId,
    id,
    budgetId,
  ]);
  return result.rowCount !== 0;
}

/** Set (or clear) the account label of a live category of the budget; false when none matched. */
export async function setCategoryAccount(
  db: Queryable,
  id: string,
  budgetId: string,
  accountId: string | null,
): Promise<boolean> {
  const result = await db.query('UPDATE categories SET account_id = $1 WHERE id = $2 AND budget_id = $3 AND deleted = false', [
    accountId,
    id,
    budgetId,
  ]);
  return result.rowCount !== 0;
}

export async function setCategoryNote(db: Queryable, id: string, budgetId: string, note: string | null): Promise<boolean> {
  const result = await db.query('UPDATE categories SET note = $1 WHERE id = $2 AND budget_id = $3 AND deleted = false', [
    note,
    id,
    budgetId,
  ]);
  return result.rowCount !== 0;
}

export async function renameCategory(db: Queryable, id: string, budgetId: string, name: string): Promise<boolean> {
  const result = await db.query('UPDATE categories SET name = $1 WHERE id = $2 AND budget_id = $3 AND deleted = false', [
    name,
    id,
    budgetId,
  ]);
  return result.rowCount !== 0;
}

export async function setCategoryHidden(db: Queryable, id: string, budgetId: string, hidden: boolean): Promise<boolean> {
  const result = await db.query('UPDATE categories SET hidden = $1 WHERE id = $2 AND budget_id = $3 AND deleted = false', [
    hidden,
    id,
    budgetId,
  ]);
  return result.rowCount !== 0;
}

/** Assign every live category of a group to `userId` (null = Shared). */
export async function setGroupCategoriesPerson(db: Queryable, groupId: string, budgetId: string, userId: string | null): Promise<void> {
  await db.query('UPDATE categories SET user_id = $1 WHERE group_id = $2 AND budget_id = $3 AND deleted = false', [
    userId,
    groupId,
    budgetId,
  ]);
}

export interface GoalColumns {
  goal_type: string | null;
  goal_target: number | null;
  goal_cadence: number | null;
  goal_cadence_frequency: number | null;
  goal_target_date: string | null;
  goal_needs_whole_amount: boolean | null;
}

export async function setCategoryGoal(db: Queryable, id: string, budgetId: string, cols: GoalColumns): Promise<boolean> {
  const result = await db.query(
    `UPDATE categories SET
        goal_type = $1,
        goal_target = $2,
        goal_cadence = $3,
        goal_cadence_frequency = $4,
        goal_target_date = $5,
        goal_needs_whole_amount = $6
       WHERE id = $7 AND budget_id = $8 AND deleted = false`,
    [
      cols.goal_type,
      cols.goal_target,
      cols.goal_cadence,
      cols.goal_cadence_frequency,
      cols.goal_target_date,
      cols.goal_needs_whole_amount,
      id,
      budgetId,
    ],
  );
  return result.rowCount !== 0;
}

/** Move one live category of the budget; returns rows updated (0 or 1). */
export async function moveCategory(db: Queryable, budgetId: string, move: { id: string; group_id: string; sort_order: number }): Promise<number> {
  const result = await db.query(
    'UPDATE categories SET group_id = $1, sort_order = $2 WHERE id = $3 AND budget_id = $4 AND deleted = false',
    [move.group_id, move.sort_order, move.id, budgetId],
  );
  return result.rowCount ?? 0;
}

export async function softDeleteCategory(db: Queryable, id: string, budgetId: string): Promise<boolean> {
  const result = await db.query('UPDATE categories SET deleted = true WHERE id = $1 AND budget_id = $2 AND deleted = false', [
    id,
    budgetId,
  ]);
  return result.rowCount !== 0;
}

/** Why a group delete is refused, beyond "there is nothing to delete". */
export type DeleteRefusal = 'not_found' | 'payment';

/** Does the category exist in this budget and is it live (not deleted)? */
export async function liveCategoryInBudget(db: Queryable, categoryId: string, budgetId: string): Promise<boolean> {
  const cat = await db.query('SELECT 1 FROM categories WHERE id = $1 AND budget_id = $2 AND deleted = false', [categoryId, budgetId]);
  return cat.rowCount !== 0;
}

// ---------------------------------------------------------------------------
// The delete wizard (YNAB parity, budget-euff; docs/ynab-plan-parity.md §2)
// ---------------------------------------------------------------------------

/** What the delete must know before it touches anything. */
export interface CategoryDeleteState {
  /** An already-deleted row can still be emptied through a destination (the Plan's "Deleted categories" repair). */
  deleted: boolean;
  /** A card's payment row: hideable, never deletable. */
  payment: boolean;
}

/** The category's own state in this budget, or null when it is not there at all. */
export async function categoryDeleteState(db: Queryable, id: string, budgetId: string): Promise<CategoryDeleteState | null> {
  const { rows } = await db.query<{ group_id: string; deleted: boolean }>(
    'SELECT group_id, deleted FROM categories WHERE id = $1 AND budget_id = $2',
    [id, budgetId],
  );
  const row = rows[0];
  if (!row) return null;
  return { deleted: row.deleted, payment: (await isCardPaymentsGroup(db, row.group_id, budgetId)) === true };
}

/**
 * How many live rows still name the category: whole transactions (a future
 * occurrence counts — it is a row in the register), split legs, scheduled rows
 * and repeat templates. Anything above zero means the delete needs a
 * destination, so that nothing is left uncategorized.
 */
export async function liveCategoryRows(db: Queryable, id: string, budgetId: string): Promise<number> {
  const { rows } = await db.query<{ n: string }>(
    `SELECT (SELECT count(*) FROM transactions
              WHERE budget_id = $2 AND category_id = $1 AND deleted = false)
          + (SELECT count(*) FROM subtransactions s
               JOIN transactions t ON t.id = s.transaction_id
              WHERE t.budget_id = $2 AND s.category_id = $1 AND t.deleted = false)
          + (SELECT count(*) FROM scheduled_transactions
              WHERE budget_id = $2 AND category_id = $1 AND deleted = false)
          + (SELECT count(*) FROM scheduled_subtransactions
              WHERE budget_id = $2 AND category_id = $1 AND deleted = false)
          + (SELECT count(*) FROM txn_repeat_rules
              WHERE budget_id = $2 AND category_id = $1 AND deleted = false) AS n`,
    [id, budgetId],
  );
  return Number(rows[0]?.n ?? 0);
}

/**
 * Move everything the category names — transactions, split legs, scheduled
 * rows, repeat templates, the model's suggestions, the accepted decisions and
 * the payee rules that default to it — onto `toId`. Assigned money moves in
 * `moveCategoryAssignments`, the person's notes in `moveCategoryNotes`; the
 * funding target is dropped (`dropCategoryTarget`).
 */
export async function moveCategoryContents(db: Queryable, budgetId: string, fromId: string, toId: string): Promise<void> {
  await db.query('UPDATE transactions SET category_id = $3 WHERE budget_id = $1 AND category_id = $2', [budgetId, fromId, toId]);
  await db.query(
    `UPDATE subtransactions s SET category_id = $3
       FROM transactions t
      WHERE t.id = s.transaction_id AND t.budget_id = $1 AND s.category_id = $2`,
    [budgetId, fromId, toId],
  );
  await db.query('UPDATE scheduled_transactions SET category_id = $3 WHERE budget_id = $1 AND category_id = $2', [budgetId, fromId, toId]);
  await db.query('UPDATE scheduled_subtransactions SET category_id = $3 WHERE budget_id = $1 AND category_id = $2', [budgetId, fromId, toId]);
  await db.query('UPDATE txn_repeat_rules SET category_id = $3 WHERE budget_id = $1 AND category_id = $2', [budgetId, fromId, toId]);
  // The accepted decision follows its transaction's new category, so its undo still flips a row it owns; a skip has no category.
  await db.query("UPDATE categorize_decisions SET category_id = $3 WHERE budget_id = $1 AND category_id = $2 AND kind = 'accept'", [
    budgetId,
    fromId,
    toId,
  ]);
  await db.query('UPDATE category_suggestions SET category_id = $3 WHERE budget_id = $1 AND category_id = $2', [budgetId, fromId, toId]);
  // A payee's "always this category" rule keeps working instead of pointing at a dead row.
  await db.query('UPDATE payees SET default_category_id = $3 WHERE budget_id = $1 AND default_category_id = $2', [budgetId, fromId, toId]);
}

/**
 * Sum the category's assigned money onto the destination, month by month, then
 * drop the source rows: the destination's Available grows by exactly what the
 * source held, so Ready to Assign is untouched (YNAB's case with activity).
 */
export async function moveCategoryAssignments(db: Queryable, budgetId: string, fromId: string, toId: string): Promise<void> {
  await db.query(
    `INSERT INTO assignments (budget_id, month, category_id, budgeted)
     SELECT budget_id, month, $3, budgeted
       FROM assignments
      WHERE budget_id = $1 AND category_id = $2 AND budgeted <> 0
     ON CONFLICT (budget_id, month, category_id)
     DO UPDATE SET budgeted = assignments.budgeted + EXCLUDED.budgeted`,
    [budgetId, fromId, toId],
  );
  await dropCategoryAssignments(db, budgetId, fromId);
}

/** Drop the category's assigned money: with no activity to carry it, it returns to Ready to Assign. */
export async function dropCategoryAssignments(db: Queryable, budgetId: string, categoryId: string): Promise<void> {
  await db.query('DELETE FROM assignments WHERE budget_id = $1 AND category_id = $2', [budgetId, categoryId]);
}

/**
 * The person's month notes are their own words, so they follow the move: a
 * month the destination already notes gets the source's note appended below it
 * (never overwritten). Empty notes are not carried — they are not writing.
 */
export async function moveCategoryNotes(db: Queryable, budgetId: string, fromId: string, toId: string): Promise<void> {
  await db.query(
    `INSERT INTO category_notes (budget_id, category_id, month, note)
     SELECT budget_id, $3, month, note
       FROM category_notes
      WHERE budget_id = $1 AND category_id = $2 AND note <> ''
     ON CONFLICT (budget_id, category_id, month)
     DO UPDATE SET note = category_notes.note || E'\\n\\n' || EXCLUDED.note`,
    [budgetId, fromId, toId],
  );
}

/**
 * The category's own configuration goes with it: a funding target is the plan
 * for this row (carrying it would silently change what the destination asks
 * for, and it may already have one), and the month notes have followed the
 * destination already (`moveCategoryNotes`), so the source keeps neither.
 */
export async function dropCategoryConfig(db: Queryable, budgetId: string, categoryId: string): Promise<void> {
  await db.query('DELETE FROM category_targets WHERE budget_id = $1 AND category_id = $2', [budgetId, categoryId]);
  await db.query('DELETE FROM category_notes WHERE budget_id = $1 AND category_id = $2', [budgetId, categoryId]);
}
