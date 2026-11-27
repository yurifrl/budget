/**
 * Card payment categories (docs/budget-engine-spec.md section 3, P8): the
 * budget's card-payment group and the payment category every open card owns.
 *
 * The plan engine links a payment category to its card by exact name, but only
 * looks at categories inside a group flagged `is_credit_card_payments`. Account
 * creation is the one path that writes that group; a restored or imported
 * budget arrives with its own groups, unflagged, so no card is ever linked and
 * card spending funds no envelope.
 *
 * What it finds, per budget:
 *  - a live flagged group: nothing to adopt; only a card with no payment
 *    category gets one (the category account creation writes, no money).
 *  - no flagged group: the one unflagged live group whose live categories all
 *    carry a card's name is adopted (both flags). More than one such group, or
 *    none, is left untouched — adopting the wrong group rewrites a plan.
 *  - no group at all to hold them: the standard 'Credit Card Payments' group is
 *    created, exactly as account creation does.
 *
 * Idempotent: a second run changes nothing. `apply: false` only reports.
 */
import type { Queryable } from '../../core/db';
import * as accountsStore from '../store/accounts';

export interface CardPaymentsReport {
  /** Cards the rules considered (open, on budget, CREDIT group). */
  cards: string[];
  /** The live group that already carried the flag, before this run. */
  flagged_group: string | null;
  /** The unflagged group this run adopts (or would adopt) as the card-payment group. */
  adopted_group: string | null;
  /** Unflagged groups whose live categories are all card names; more than one is ambiguous. */
  candidates: string[];
  /** Why no group was adopted (`null` when one was adopted, or none was needed). */
  reason: 'already_flagged' | 'no_candidate' | 'ambiguous' | null;
  /** Whether a run with `apply` creates the standard group (no group left to hold the categories). */
  creates_group: boolean;
  /** Cards with no payment category in that group; each gets one when applying. */
  categories_missing: string[];
}

interface GroupRow {
  id: string;
  name: string;
  flagged: boolean;
  categories: string[];
}

/** Fold the group × category read into one row per group, keeping display order. */
function foldGroups(rows: readonly accountsStore.GroupCategoriesRow[]): GroupRow[] {
  const groups: GroupRow[] = [];
  for (const row of rows) {
    const last = groups[groups.length - 1];
    if (!last || last.id !== row.group_id) {
      groups.push({ id: row.group_id, name: row.group_name, flagged: row.card_payments, categories: [] });
    }
    if (row.category_name !== null) groups[groups.length - 1].categories.push(row.category_name);
  }
  return groups;
}

/**
 * Bring the budget's card-payment group and its per-card categories in step
 * with the budget's open cards. See the file header for what is adopted and
 * what is left alone; returns the plan and, with `apply`, executes it.
 */
export async function repairCardPayments(
  db: Queryable,
  budgetId: string,
  options: { apply: boolean },
): Promise<CardPaymentsReport> {
  const cards = await accountsStore.listCards(db, budgetId);
  const groups = foldGroups(await accountsStore.listGroupsWithCategories(db, budgetId));
  const cardNames = new Set(cards.map((card) => card.name));

  const flagged = groups.find((g) => g.flagged);
  const candidates = flagged ? [] : groups.filter((g) => g.categories.length > 0 && g.categories.every((name) => cardNames.has(name)));
  const adopted = candidates.length === 1 ? candidates[0] : undefined;
  const holder = flagged ?? adopted;

  let reason: CardPaymentsReport['reason'] = null;
  if (flagged) reason = 'already_flagged';
  else if (candidates.length === 0) reason = 'no_candidate';
  else if (candidates.length > 1) reason = 'ambiguous';

  const report: CardPaymentsReport = {
    cards: cards.map((card) => card.name),
    flagged_group: flagged?.name ?? null,
    adopted_group: adopted?.name ?? null,
    candidates: candidates.map((g) => g.name),
    reason,
    creates_group: !holder && cards.length > 0,
    categories_missing: cards
      .filter((card) => card.type === 'creditCard')
      .filter((card) => !holder?.categories.includes(card.name))
      .map((card) => card.name),
  };
  if (!options.apply) return report;

  if (adopted) await accountsStore.setGroupCardPayments(db, adopted.id, budgetId);
  let holderId = holder?.id;
  if (!holderId && report.creates_group) holderId = await accountsStore.insertCardPaymentsGroup(db, budgetId);
  if (holderId) {
    for (const name of report.categories_missing) {
      await accountsStore.insertCardPaymentCategoryIfMissing(db, budgetId, holderId, name);
    }
  }
  return report;
}
