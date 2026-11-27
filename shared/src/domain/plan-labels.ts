/**
 * The plan's label rules: which person and which account a category belongs to.
 * PURE, and the one definition both halves read, so a client filter and the
 * label the server stored can never disagree.
 *
 * Both labels are stored per row — `categories.user_id`, `categories.account_id`
 * and `category_groups.account_id`. Only the account label inherits: a category
 * without its own label is labelled through its group, so one group label tags
 * a whole section of the Plan.
 *
 * A person does NOT inherit. `category_groups` carries no person column; the
 * group-person operation (`budget_categories_set_group_person`) writes the
 * column onto every category of the group, so each category owns its person and
 * `effectivePersonId` has no group to fall back to.
 *
 * Callers pass their own shape; the rules only read the label fields, so the
 * client's model (camelCase) and a mapped server row both work unchanged.
 */

/** A plan row's own labels (absent = none, e.g. a row from an older backup). */
export type OwnAccountLabel = { accountId?: string | null };
export type OwnPersonLabel = { userId?: string | null };

/**
 * The account a category is labelled with: its own label, else its group's,
 * else null (unlabelled). `group` may be omitted when the caller has no group
 * (a dangling group reference resolves to the category's own label).
 */
export function effectiveAccountId(category: OwnAccountLabel, group?: OwnAccountLabel | null): string | null {
  return category.accountId ?? group?.accountId ?? null;
}

/** The person a category belongs to: its own value, else null (Shared). */
export function effectivePersonId(category: OwnPersonLabel): string | null {
  return category.userId ?? null;
}
