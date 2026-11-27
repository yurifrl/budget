/**
 * The app's "does this row still need a category?" rule. PURE.
 *
 * One rule consumed twice:
 *  - the client register uses `categoryNeed` to choose the category cell
 *    ("Needs category", "Transfer", "Split", "Ready to Assign", the category
 *    name);
 *  - the API categorizer uses `needsCategory` as the oracle its candidate SQL
 *    is tested against (api/src/categorize/candidate-rule.test.ts), so a
 *    transaction the register says needs a category is exactly one a run may
 *    suggest a category for.
 *
 * The caller supplies the facts the rule does not compute itself:
 * `transferPending` comes from the server's transfer plan (`transferOverview`
 * pending: a payee-rule row waiting for its other side) and `transferPayee`
 * from `isInternalTransferPayee` with the budget's accounts. This keeps the
 * rule independent of budget/plumbing shape. There is no transfer to an
 * account outside the budget (owner, budget-dt00: "that is just a
 * transaction"): such a row needs a category like any other.
 *
 * Order matters and mirrors the register cell: an auto-booked adjustment never
 * needs a category; a categorized row does not; a split parent shows Split; a
 * row the transfer plan marked pending shows Transfer; an internal
 * "Transfer : <account>" payee shows Transfer; money in goes to Ready to
 * Assign; everything else needs a category.
 */

/**
 * Every payee name the app itself books as a balance edit — the row that sets
 * or re-states an account's money. One list, one check: the engine routes a
 * balance row on cash straight to Ready to Assign, the register shows it as
 * "Ready to Assign", and a balance row never needs a category (budget-vyk0).
 * Exact match on the stored English text, which the app writes.
 */
export const SYSTEM_STARTING_BALANCE_PAYEE = 'Starting Balance';
/** Stored payee of a reconcile / working-balance edit (English, identity). */
export const SYSTEM_RECONCILIATION_PAYEE = 'Reconciliation Adjustment';
/** Stored payee an older build wrote for the same reconcile edit. */
export const SYSTEM_RECONCILIATION_LEGACY_PAYEE = 'Reconciliation Balance Adjustment';
/** Stored payee of a legacy opening/balance edit (English, identity). */
export const SYSTEM_BALANCE_ADJUSTMENT_PAYEE = 'Balance Adjustment';

/**
 * The four names as data, for consumers that need the list itself: the
 * categorizer's candidate SQL builds its `not in (...)` from this, so the
 * database and the register cannot disagree about what a balance edit is.
 */
export const BALANCE_ROW_PAYEES: readonly string[] = [
  SYSTEM_STARTING_BALANCE_PAYEE,
  SYSTEM_RECONCILIATION_PAYEE,
  SYSTEM_RECONCILIATION_LEGACY_PAYEE,
  SYSTEM_BALANCE_ADJUSTMENT_PAYEE,
];

const BALANCE_ROW_PAYEE_SET: ReadonlySet<string> = new Set(BALANCE_ROW_PAYEES);

/** The one check every consumer shares: is this payee a balance edit? */
export function isBalanceRowPayee(name: string | null | undefined): boolean {
  return name != null && BALANCE_ROW_PAYEE_SET.has(name);
}

export type CategoryNeedInput = {
  payee: string | null;
  categoryId: string | null;
  /** Number of live split legs; a split parent carries categoryId null. */
  splitCount: number;
  /**
   * Signed amount in the caller's unit (the API uses milliunits, the client
   * cents). Only the sign is read: money in does not need a category.
   */
  amount: number;
  /** The transfer plan's pending state for this row (`waiting`), or null. */
  transferPending: 'waiting' | null;
  /** The payee is the app's internal "Transfer : <on-budget account>" payee. */
  transferPayee: boolean;
};

export type CategoryNeedReason =
  | 'categorized'
  | 'reconciliation'
  | 'split'
  | 'transfer_waiting'
  | 'transfer'
  | 'inflow'
  | 'needs_category';

export function categoryNeed(input: CategoryNeedInput): CategoryNeedReason {
  if (isBalanceRowPayee(input.payee)) return 'reconciliation';
  if (input.categoryId != null) return 'categorized';
  if (input.splitCount > 0) return 'split';
  if (input.transferPending === 'waiting') return 'transfer_waiting';
  if (input.transferPayee) return 'transfer';
  if (input.amount > 0) return 'inflow';
  return 'needs_category';
}

/** The one boolean both consumers need. */
export function needsCategory(input: CategoryNeedInput): boolean {
  return categoryNeed(input) === 'needs_category';
}
