/**
 * Which categories a transaction may be put in. The app's own categories
 * (flagged `internal`) and the "Credit Card Payments" group's categories are
 * never picked for a transaction: card payments are made with a transfer to
 * the card's transfer payee, and the engine fills those envelopes. PURE.
 */

import { DEFAULT_GROUP_NAME } from '@shared/domain/category-groups';

import type { Category, CategoryGroup } from './types';

type GroupFlags = Pick<CategoryGroup, 'id' | 'isCreditCardPayments' | 'internal'>;

/** True when the person's own categories go in this group. */
export function isPickableGroup(group: Omit<GroupFlags, 'id'>): boolean {
  return !group.internal && !group.isCreditCardPayments;
}

/**
 * Where a category created from a picker goes when nobody chose a group: the first of the person's own, in plan order. Never
 * `groups[0]`, which can be the credit card payments group.
 */
export function defaultGroup<G extends GroupFlags>(groups: readonly G[]): G | undefined {
  return groups.find(isPickableGroup);
}

/**
 * The id of the group a category created from a picker goes in. When the caller's list has none of the person's own (only
 * Credit Card Payments, or not loaded yet), the server's list is read before a group is created, so an existing one is used.
 */
export async function groupIdForNewCategory(
  groups: readonly GroupFlags[],
  server: { listGroups: () => Promise<readonly GroupFlags[]>; createGroup: (name: string) => Promise<{ id: string }> },
): Promise<string> {
  const group = defaultGroup(groups) ?? defaultGroup(await server.listGroups()) ?? (await server.createGroup(DEFAULT_GROUP_NAME));
  return group.id;
}

/** The id of the choice that stands for a group not created yet. */
export const NEW_GROUP_ID = '';

/**
 * The groups to offer where the person chooses one for a new category: their own, or the default group while they have
 * none. `groupIdForNewCategory` creates that one when the category is saved.
 */
export function groupChoices(groups: readonly (GroupFlags & Pick<CategoryGroup, 'name'>)[]): { id: string; name: string }[] {
  const own = groups.filter(isPickableGroup).map(({ id, name }) => ({ id, name }));
  return own.length > 0 ? own : [{ id: NEW_GROUP_ID, name: DEFAULT_GROUP_NAME }];
}

/** True when a transaction may carry this category. */
export function isPickableCategory(category: Pick<Category, 'groupId' | 'internal'>, groups: readonly GroupFlags[]): boolean {
  if (category.internal) return false;
  const group = groups.find((g) => g.id === category.groupId);
  return group === undefined || isPickableGroup(group);
}

/** The categories any category picker lists (order kept). */
export function pickableCategories<C extends Pick<Category, 'groupId' | 'internal'>>(categories: readonly C[], groups: readonly GroupFlags[]): C[] {
  return categories.filter((c) => isPickableCategory(c, groups));
}
