/**
 * The `account_group` an account type belongs to (0004 sync invariant: the
 * shared database mirrors type into account_group, and the plan engine reads
 * the group — a card is an on-budget CREDIT account, nothing else).
 *
 * PURE.
 */

/** Types that belong in the CREDIT group (a card: the plan gives it a payment envelope). */
export const CREDIT_ACCOUNT_TYPES: Record<string, true> = { creditCard: true, lineOfCredit: true };

/** The group of an open account of this type; a closed account goes to CLOSED (set elsewhere). */
export function accountGroupForType(type: string): 'CASH' | 'CREDIT' {
  return CREDIT_ACCOUNT_TYPES[type] ? 'CREDIT' : 'CASH';
}
