/**
 * Pure rules behind the account register (AccountsScreen, the linked-account
 * register): category cell text, row filtering and search.
 */

import { categoryNeed } from '@shared/domain/category-needs';

import { computeRunningBalances, workingBalance } from './engine';
import { t as tr } from './i18n';
import { matchesSystemName } from './systemNames';
import { isBudgetTransfer, transferAccountOfPayee } from './transfers';
import type { Account, Budget, Cents, Transaction } from './types';

/**
 * Category cell text for a register row. YNAB shows every auto-booked
 * adjustment (reconcile or working-balance edit, including close zeroing)
 * categorized to Inflow: Ready to Assign. A transfer between two on-budget
 * accounts (the row's transfer pointer, see `isBudgetTransfer`) reads
 * "Category not needed": it has no category and can take none.
 */
export function registerCategoryCell(
  budget: Pick<Budget, 'accounts' | 'categories'>,
  t: Pick<Transaction, 'accountId' | 'payee' | 'categoryId' | 'splits' | 'inflow' | 'transferPending' | 'transferAccountId'>,
): { text: string; warn: boolean; /** Greyed: the row carries no category and takes none. */ notNeeded?: boolean } {
  // The rule itself lives in @shared/domain/category-needs; the API's
  // categorizer is tested against the same function.
  const transfer = isBudgetTransfer(budget.accounts, t);
  const need = categoryNeed({
    payee: t.payee,
    // Money that stays inside the budget carries no category, whatever a stored row still holds.
    categoryId: transfer ? null : t.categoryId,
    splitCount: t.splits?.length ?? 0,
    amount: t.inflow,
    transferPending: t.transferPending ?? null,
    transferPayee: transfer,
  });
  switch (need) {
    case 'reconciliation':
      return { text: tr('register.readyToAssign'), warn: false };
    case 'categorized': {
      const cat = budget.categories.find((c) => c.id === t.categoryId);
      return { text: cat?.name ?? '?', warn: false };
    }
    case 'split':
      return { text: tr('register.split', { count: t.splits?.length ?? 0 }), warn: false };
    case 'transfer_waiting':
      return { text: tr('register.transferWaiting'), warn: false };
    case 'transfer':
      return { text: tr('register.notNeeded'), warn: false, notNeeded: true };
    case 'inflow':
      return { text: tr('register.readyToAssign'), warn: false };
    case 'needs_category':
      return { text: tr('register.needsCategory'), warn: true };
  }
}

/**
 * Rows in the register's scope, newest first. All Accounts hides
 * closed-account rows unless the View toggle is on (closed accounts are
 * immutable; YNAB parity); an explicit account selection always shows its
 * full register.
 */
export function scopeRegisterTxns(
  budget: Pick<Budget, 'accounts' | 'transactions'>,
  selectedAccountId: string | null,
  showClosedTxns: boolean,
): Transaction[] {
  const txns = selectedAccountId
    ? budget.transactions.filter((t) => t.accountId === selectedAccountId)
    : budget.transactions.filter((t) => {
        const group = budget.accounts.find((a) => a.id === t.accountId)?.group;
        return showClosedTxns || group !== 'CLOSED';
      });
  return [...txns].sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
}

/** The register's view options and search, as the toolbar and banner set them. */
export interface RegisterFilter {
  /** Reconciled rows stay hidden unless View Options opts in. */
  showReconciled: boolean;
  /** Approval banner "View": unapproved rows only. */
  showUnapprovedOnly: boolean;
  /** Inclusive ISO bounds; '' = open. */
  dateFrom: string;
  dateTo: string;
  searchQuery: string;
}

/**
 * Register rows: the banner "View" filter (unapproved only) composed with the
 * view options and the toolbar search: payee / category / memo substrings,
 * plus an exact amount match when the query parses as money (`parseMoney` is
 * the user's locale parser).
 */
export function filterRegisterTxns(
  transactions: Transaction[],
  filter: RegisterFilter,
  categories: Budget['categories'],
  parseMoney: (input: string) => Cents,
): Transaction[] {
  let rows = transactions;
  // Reconciled rows stay hidden unless View Options opts in (syscd-app-lqu);
  // this is also what drops them right after a successful reconcile
  // (syscd-app-qfr).
  if (!filter.showReconciled) rows = rows.filter((t) => t.cleared !== 'reconciled');
  if (filter.showUnapprovedOnly) rows = rows.filter((t) => !t.approved);
  if (filter.dateFrom) rows = rows.filter((t) => t.date >= filter.dateFrom);
  if (filter.dateTo) rows = rows.filter((t) => t.date <= filter.dateTo);
  const q = filter.searchQuery.trim().toLowerCase();
  if (!q) return rows;
  const qCents = parseMoney(filter.searchQuery);
  return rows.filter((t) => {
    const cat = categories.find((c) => c.id === t.categoryId);
    if (qCents !== 0 && (t.inflow === qCents || t.outflow === qCents)) return true;
    return (
      matchesSystemName(t.payee ?? '', q) ||
      (cat?.name ?? '').toLowerCase().includes(q) ||
      (t.memo ?? '').toLowerCase().includes(q)
    );
  });
}

/**
 * Future-dated rows leave the register and render in the "Scheduled
 * Transactions" section (syscd-app-5nz); the rest stay in the list. Derived
 * upcoming card installments always go to Scheduled, even once their
 * projected date has passed: they are read-only placeholders, never register
 * rows (selection, bulk actions and the row editor work on stored rows). So
 * does an occurrence of a repeat rule that is still planned then: it waits for
 * a closed account (`isPausedRepeat`).
 */
export function splitScheduled(
  rows: Transaction[],
  today: string,
): { register: Transaction[]; scheduled: Transaction[] } {
  const scheduled = (t: Transaction) => t.date > today || t.upcoming || t.installment != null;
  return {
    register: rows.filter((t) => !scheduled(t)),
    scheduled: rows.filter(scheduled),
  };
}

/**
 * Is this planned occurrence of a repeat rule paused? The server books none
 * from or into a closed account until that account is reopened.
 */
export function isPausedRepeat(
  accounts: readonly Pick<Account, 'id' | 'group'>[],
  payees: Parameters<typeof transferAccountOfPayee>[0],
  t: Pick<Transaction, 'accountId' | 'payeeId' | 'upcoming' | 'repeatRuleId'>,
): boolean {
  if (!t.upcoming || !t.repeatRuleId) return false;
  const involved = [t.accountId, transferAccountOfPayee(payees, t.payeeId)];
  return accounts.some((a) => a.group === 'CLOSED' && involved.includes(a.id));
}

/**
 * A derived installment's payee split for display: the purchase name and the
 * "kk/NN" fraction, so a narrow row can truncate the name and keep the
 * fraction visible. Null for any other row.
 */
export function installmentParts(t: Pick<Transaction, 'payee' | 'installment'>): { name: string; fraction: string } | null {
  if (!t.installment) return null;
  const pad = (n: number) => String(n).padStart(2, '0');
  const fraction = `${pad(t.installment.number)}/${pad(t.installment.total)}`;
  const payee = t.payee ?? '';
  const name = payee.endsWith(fraction) ? payee.slice(0, -fraction.length).trim() : payee.trim();
  return { name, fraction };
}

/**
 * Sum of the derived upcoming card installments in `transactions`, as a
 * positive amount owed (cents). The account header shows it as "Future
 * installments" when it is above zero.
 */
export function futureInstallmentsTotal(transactions: readonly Transaction[]): Cents {
  let total = 0;
  for (const t of transactions) if (t.installment) total += t.outflow - t.inflow;
  return total;
}

/**
 * Running balance (syscd-app-ojj, off by default): YNAB semantics, the
 * newest row's running balance equals the account's working balance and the
 * column walks backwards through the register. Computed over the account's
 * full register (not the filtered view) so search/option filters never
 * distort the numbers.
 */
export function registerRunningBalances(
  show: boolean,
  account: Account | undefined,
  transactions: Transaction[],
  today: string,
): Map<string, Cents> {
  if (!show || !account) return new Map<string, Cents>();
  return computeRunningBalances(
    transactions.filter((t) => t.date <= today && t.installment == null),
    workingBalance(account),
  );
}

/** Header balance formula totals over the accounts in scope. */
export function scopeBalances(accounts: readonly Account[]): { cleared: Cents; uncleared: Cents; working: Cents } {
  return {
    cleared: accounts.reduce((s, a) => s + a.clearedBalance, 0),
    uncleared: accounts.reduce((s, a) => s + a.unclearedBalance, 0),
    working: accounts.reduce((s, a) => s + workingBalance(a), 0),
  };
}

/**
 * The bank's figure to show beside the working balance, or null when there is
 * nothing to show: only a single credit account in scope, and only when the
 * bank's figure differs from cleared + uncleared — the bank counting a pending
 * installment or payment the app still holds as uncleared. The mapping already
 * made that comparison in milliunits and left `settledBalance` off when the
 * figures agree, so there is no rounding to get wrong here.
 */
export function settledTerm(account: Account | null | undefined): Cents | null {
  if (!account || account.group !== 'CREDIT') return null;
  return account.settledBalance ?? null;
}
