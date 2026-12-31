/**
 * Budget store: accounts. SQL only (moved verbatim from the route files);
 * every function takes a Queryable (pool or transaction client).
 */
import type { Queryable } from '../../core/db';
import type { accountRowSchema } from '@shared/contracts/budget/outputs';
import type { AccountType } from '@shared/contracts/budget/schemas';
import type { InstallmentFacts } from '@shared/domain/installments';
import type { z } from '@shared/zod';
import { INSTALLMENT_FACTS_SQL } from '../../connections';
import { personRefSql, type PersonRefRow } from '../../user';
import { clearBankIdentityOnRelink } from './bank-identity-fill';
import { groupOrderSql } from './group-order';

/** `closed` of an account that belongs to `budgetId`; undefined when it does not exist there. */
export async function findAccountInBudget(
  db: Queryable,
  accountId: string,
  budgetId: string,
): Promise<{ closed: boolean } | undefined> {
  const r = await db.query<{ closed: boolean }>('SELECT closed FROM accounts WHERE id = $1 AND budget_id = $2', [
    accountId,
    budgetId,
  ]);
  return r.rows[0];
}

/** Live (not deleted) account of the budget? A plan label may only name one of these. */
export async function liveAccountInBudget(db: Queryable, accountId: string, budgetId: string): Promise<boolean> {
  const r = await db.query('SELECT 1 FROM accounts WHERE id = $1 AND budget_id = $2 AND deleted = false', [accountId, budgetId]);
  return r.rowCount !== 0;
}

/**
 * Live account ids of a budget keyed by name, for a plan-only restore, which
 * re-labels plan rows against the accounts the budget already has (register
 * rows are not replaced). A name two accounts share maps to null: an ambiguous
 * match drops the label instead of guessing.
 */
export async function liveAccountIdsByName(db: Queryable, budgetId: string): Promise<Map<string, string | null>> {
  const r = await db.query<{ id: string; name: string }>(
    'SELECT id, name FROM accounts WHERE budget_id = $1 AND deleted = false',
    [budgetId],
  );
  const byName = new Map<string, string | null>();
  for (const row of r.rows) byName.set(row.name, byName.has(row.name) ? null : row.id);
  return byName;
}

/**
 * One `accounts` row as the driver hands it over: the contract's row without
 * the read-only extra the routes add (`settled_balance`). Money columns are
 * integers (`core/db` parses INT8 into numbers); the timestamps stay `Date`
 * here — the wire carries their JSON form, which is what `accountRowSchema`
 * validates.
 */
export type AccountDbRow = Omit<z.infer<typeof accountRowSchema>, 'settled_balance' | 'last_reconciled_at'> & {
  last_reconciled_at: string | Date | null;
};

/** Live accounts of a budget with the linking user's person-ref columns (LEFT JOIN connections/users). */
export async function listAccountsWithLinker(db: Queryable, budgetId: string): Promise<(AccountDbRow & PersonRefRow)[]> {
  const result = await db.query<AccountDbRow & PersonRefRow>(
    `SELECT a.*, ${personRefSql('u')}
         FROM accounts a
         LEFT JOIN connections c ON c.id = a.connection_id
         LEFT JOIN users u ON u.id = c.user_id
        WHERE a.budget_id = $1 AND a.deleted = false
        ORDER BY a.sort_order`,
    [budgetId],
  );
  return result.rows;
}

/** One pending ledger row with what the settled balance needs (see `budget/domain/settled-balance`). */
export type PendingCommitRow = {
  account_id: string;
  /** Signed milliunits. */
  amount: number;
  /** The row is a leg of a transfer between two budget accounts. */
  transferred: boolean;
  /** The bank sent it; false for a row with no synced origin. */
  from_bank: boolean;
  /** The bank sent the row's transfer peer — a card payment is usually synced on one side only. */
  peer_from_bank: boolean;
  /** Its card data; null when the bank sent none. */
  installment: InstallmentFacts | null;
};

/**
 * Every live, pending (`uncleared`), non-upcoming ledger row of `accountIds`
 * in the budget. Exactly the rows the cached uncleared balance holds, so the
 * settled figure is that balance minus the rows the bank has not committed.
 *
 * Each row says whether the bank sent it and, for a transfer leg, its peer:
 * `connection_transactions` and `pluggy_*` hold one row per transaction (their
 * primary key is `transaction_id`), so no join can multiply the amount.
 */
export async function listPendingCommitRows(
  db: Queryable,
  budgetId: string,
  accountIds: readonly string[],
): Promise<PendingCommitRow[]> {
  if (accountIds.length === 0) return [];
  const result = await db.query<PendingCommitRow>(
    `SELECT t.account_id, t.amount, t.transfer_transaction_id IS NOT NULL AS transferred,
            s.raw_received_at IS NOT NULL AS from_bank, peer.raw_received_at IS NOT NULL AS peer_from_bank,
            ${INSTALLMENT_FACTS_SQL} AS installment
       FROM transactions t
       LEFT JOIN connection_transactions s ON s.transaction_id = t.id AND s.budget_id = t.budget_id
       LEFT JOIN pluggy_transactions pt ON pt.transaction_id = s.transaction_id
       LEFT JOIN pluggy_card_transactions pc ON pc.transaction_id = s.transaction_id
       LEFT JOIN connection_transactions peer ON peer.transaction_id = t.transfer_transaction_id AND peer.budget_id = t.budget_id
      WHERE t.budget_id = $1 AND t.account_id = ANY($2)
        AND t.cleared = 'uncleared' AND NOT t.deleted AND NOT t.upcoming`,
    [budgetId, accountIds],
  );
  return result.rows;
}

export async function budgetExists(db: Queryable, budgetId: string): Promise<boolean> {
  const budgetCheck = await db.query('SELECT 1 FROM budgets WHERE id = $1', [budgetId]);
  return budgetCheck.rowCount !== 0;
}

/**
 * Serialize writes of one budget that first look at what it has (an account's name,
 * the first ordinary group): a row lock on the budget that other writers (FK checks
 * take only KEY SHARE) do not conflict with.
 * Held until the caller's transaction ends. False when the budget is missing.
 */
export async function lockBudgetRow(db: Queryable, budgetId: string): Promise<boolean> {
  const r = await db.query('SELECT 1 FROM budgets WHERE id = $1 FOR NO KEY UPDATE', [budgetId]);
  return r.rowCount !== 0;
}

/**
 * An OPEN (not closed, not deleted) account of the budget whose name equals
 * `name` ignoring case and runs of spaces; `exceptAccountId` is left out.
 */
export async function findOpenAccountNamed(
  db: Queryable,
  budgetId: string,
  name: string,
  exceptAccountId: string | null,
): Promise<{ id: string; name: string } | undefined> {
  const norm = (col: string) => `lower(btrim(regexp_replace(${col}, '\\s+', ' ', 'g')))`;
  const r = await db.query<{ id: string; name: string }>(
    `SELECT id, name FROM accounts
      WHERE budget_id = $1 AND NOT deleted AND NOT closed
        AND ($3::text IS NULL OR id <> $3::text)
        AND ${norm('name')} = ${norm('$2::text')}
      ORDER BY created_at LIMIT 1`,
    [budgetId, name, exceptAccountId],
  );
  return r.rows[0];
}

/** One account row by id, live or deleted; undefined when the id is unknown. */
export async function getAccount(db: Queryable, accountId: string): Promise<AccountDbRow | undefined> {
  const row = await db.query<AccountDbRow>('SELECT * FROM accounts WHERE id = $1', [accountId]);
  return row.rows[0];
}

export async function insertAccount(
  db: Queryable,
  a: {
    budgetId: string;
    name: string;
    type: AccountType;
    accountGroup: 'CASH' | 'CREDIT';
    onBudget: boolean;
    userId: string | null;
    currency: string | null;
  },
): Promise<string> {
  const created = await db.query<{ id: string }>(
    `INSERT INTO accounts (budget_id, name, type, account_group, on_budget, user_id, currency)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING id`,
    [a.budgetId, a.name, a.type, a.accountGroup, a.onBudget, a.userId, a.currency],
  );
  return created.rows[0].id;
}

/** Set (or clear, with null) an account's ISO 4217 currency. */
export async function setAccountCurrency(db: Queryable, accountId: string, currency: string | null): Promise<void> {
  await db.query('UPDATE accounts SET currency = $2 WHERE id = $1', [accountId, currency]);
}

/**
 * Bank sync: adopt the provider's currency for a linked account only while
 * the account has none — a user-set (or earlier adopted) value is never
 * overwritten. True when the row changed.
 */
export async function adoptAccountCurrency(db: Queryable, accountId: string, currency: string): Promise<boolean> {
  const res = await db.query('UPDATE accounts SET currency = $2 WHERE id = $1 AND currency IS NULL', [accountId, currency]);
  return (res.rowCount ?? 0) > 0;
}

export async function insertCardPaymentsGroup(db: Queryable, budgetId: string): Promise<string> {
  return (
    await db.query<{ id: string }>(
      `INSERT INTO category_groups (budget_id, name, sort_order, is_credit_card_payments, internal)
         VALUES ($1, 'Credit Card Payments', 0, true, true) RETURNING id`,
      [budgetId],
    )
  ).rows[0]!.id;
}

/** Insert the card's payment category unless a live one with that name exists in the group. */
export async function insertCardPaymentCategoryIfMissing(
  db: Queryable,
  budgetId: string,
  groupId: string,
  name: string,
): Promise<void> {
  await db.query(
    `INSERT INTO categories (budget_id, group_id, name, sort_order)
     SELECT $1, $2, $3, COALESCE((SELECT MAX(sort_order) + 1 FROM categories WHERE group_id = $2), 0)
      WHERE NOT EXISTS (SELECT 1 FROM categories WHERE group_id = $2 AND name = $3 AND NOT deleted)`,
    [budgetId, groupId, name],
  );
}

export interface CardRow {
  id: string;
  name: string;
  type: AccountType;
}

/** The budget's cards, as the plan engine sees them: open, on budget, CREDIT group. */
export async function listCards(db: Queryable, budgetId: string): Promise<CardRow[]> {
  return (
    await db.query<CardRow>(
      `SELECT id, name, type FROM accounts
        WHERE budget_id = $1 AND NOT deleted AND NOT closed AND on_budget AND account_group = 'CREDIT'
        ORDER BY sort_order, name, id`,
      [budgetId],
    )
  ).rows;
}

export interface GroupCategoriesRow {
  group_id: string;
  group_name: string;
  card_payments: boolean;
  category_name: string | null;
}

/** Every live group of the budget with each live category name (a row per category; null when none). */
export async function listGroupsWithCategories(db: Queryable, budgetId: string): Promise<GroupCategoriesRow[]> {
  return (
    await db.query<GroupCategoriesRow>(
      `SELECT g.id AS group_id, g.name AS group_name, g.is_credit_card_payments AS card_payments,
              c.name AS category_name
         FROM category_groups g
         LEFT JOIN categories c ON c.group_id = g.id AND NOT c.deleted
        WHERE g.budget_id = $1 AND NOT g.deleted
        ORDER BY ${groupOrderSql('g')}, c.sort_order, c.name`,
      [budgetId],
    )
  ).rows;
}

/** Flag a live group as the card-payment group (both flags, exactly as account creation writes them). */
export async function setGroupCardPayments(db: Queryable, groupId: string, budgetId: string): Promise<void> {
  await db.query(
    `UPDATE category_groups SET is_credit_card_payments = true, internal = true
      WHERE id = $1 AND budget_id = $2 AND NOT deleted`,
    [groupId, budgetId],
  );
}

/**
 * Whether this group is the budget's card-payment group. THE definition every
 * reader shares: `repairCardPayments` writes that flag and the delete guards
 * honour it, so no second idea of "the card payment group" exists. Null when
 * the group is not a live group of this budget.
 */
export async function isCardPaymentsGroup(db: Queryable, groupId: string, budgetId: string): Promise<boolean | null> {
  const { rows } = await db.query<{ payment: boolean }>(
    'SELECT is_credit_card_payments AS payment FROM public.category_groups WHERE id = $1 AND budget_id = $2 AND deleted = false',
    [groupId, budgetId],
  );
  return rows[0] ? rows[0].payment : null;
}

/** Opening-balance transaction of a new account (uncleared, approved, today). */
export async function insertOpeningBalanceTransaction(
  db: Queryable,
  budgetId: string,
  accountId: string,
  payeeId: string,
  amountMilli: number,
  date: string,
): Promise<void> {
  await db.query(
    `INSERT INTO transactions
          (budget_id, account_id, date, payee_id, category_id, memo, amount, cleared, approved, repeat, deleted)
         VALUES ($1, $2, $5, $3, NULL, '', $4, 'uncleared', true, 'never', false)`,
    [budgetId, accountId, payeeId, amountMilli, date],
  );
}

export async function setUnclearedBalance(db: Queryable, accountId: string, milli: number): Promise<void> {
  await db.query('UPDATE accounts SET uncleared_balance = $1 WHERE id = $2', [milli, accountId]);
}

export async function getAccountForUpdateCheck(db: Queryable, accountId: string) {
  const accResult = await db.query<{ budget_id: string; closed: boolean; name: string; type: AccountType; on_budget: boolean }>(
    'SELECT budget_id, closed, name, type, on_budget FROM accounts WHERE id = $1',
    [accountId],
  );
  return accResult.rows[0];
}

/** The stored balances, locked until the caller's transaction ends: read them after every row it writes. */
export async function lockAccountBalances(db: Queryable, accountId: string) {
  const current = await db.query<{ cleared_balance: string; uncleared_balance: string }>(
    'SELECT cleared_balance, uncleared_balance FROM accounts WHERE id = $1 FOR NO KEY UPDATE',
    [accountId],
  );
  return current.rows[0];
}

export async function addToUnclearedBalance(db: Queryable, accountId: string, diffMilli: number): Promise<void> {
  await db.query('UPDATE accounts SET uncleared_balance = uncleared_balance + $1 WHERE id = $2', [diffMilli, accountId]);
}

/** Set `closed`, keeping account_group in step. */
export async function setAccountClosed(db: Queryable, accountId: string, closed: boolean): Promise<void> {
  await db.query(
    "UPDATE accounts SET closed = $2, account_group = CASE WHEN $2 THEN 'CLOSED'::account_group ELSE CASE WHEN type IN ('creditCard','lineOfCredit') THEN 'CREDIT'::account_group ELSE 'CASH'::account_group END END WHERE id = $1",
    [accountId, closed],
  );
}

/** Rename the name-linked card payment category (live, in the CCP group, no clash). */
export async function renameCardPaymentCategory(db: Queryable, budgetId: string, oldName: string, newName: string): Promise<void> {
  await db.query(
    `UPDATE categories c SET name = $3
             FROM category_groups g
            WHERE g.id = c.group_id AND g.is_credit_card_payments AND c.budget_id = $1
              AND c.name = $2 AND NOT c.deleted
              AND NOT EXISTS (SELECT 1 FROM categories x WHERE x.group_id = c.group_id AND x.name = $3 AND NOT x.deleted)`,
    [budgetId, oldName, newName],
  );
}

export async function setAccountNameNote(db: Queryable, accountId: string, name: string | null, note: string | null): Promise<void> {
  await db.query('UPDATE accounts SET name = COALESCE($2, name), note = $3 WHERE id = $1', [accountId, name, note]);
}

export async function setAccountUser(db: Queryable, accountId: string, userId: string | null): Promise<void> {
  await db.query('UPDATE accounts SET user_id = $2 WHERE id = $1', [accountId, userId]);
}

export async function unlinkAccount(db: Queryable, accountId: string): Promise<void> {
  await db.query(
    'UPDATE accounts SET connection_id = NULL, external_account_id = NULL, institution = NULL WHERE id = $1',
    [accountId],
  );
}

/** Other live accounts already linked to this upstream account (strict 1:1 check). */
export async function findOtherAccountLinkedTo(
  db: Queryable,
  accountId: string,
  connectionId: string,
  externalAccountId: string,
): Promise<boolean> {
  const taken = await db.query<{ id: string }>(
    `SELECT id FROM accounts
            WHERE connection_id = $2 AND external_account_id = $3 AND id <> $1 AND NOT deleted`,
    [accountId, connectionId, externalAccountId],
  );
  return taken.rows.length > 0;
}

/**
 * An unfinished history import starts over, from today back, when the account is about to show another bank account
 * (budget-cen7): the point it had reached says nothing about the new one, whose rows after that day would never be read.
 */
async function restartHistoryImportOnRelink(db: Queryable, accountId: string, externalAccountId: string): Promise<void> {
  await db.query(
    `UPDATE connection_account_backfill b SET cursor = NULL, before_date = CURRENT_DATE, rows_pulled = 0, updated_at = now()
       FROM accounts a
      WHERE b.account_id = $1 AND a.id = b.account_id AND a.external_account_id IS DISTINCT FROM $2`,
    [accountId, externalAccountId],
  );
}

/** The caller holds the budget's import lock (`lockBudgetImportWritesWithin`), so no sync is writing how far an import got. */
export async function linkAccount(
  db: Queryable,
  accountId: string,
  connectionId: string,
  externalAccountId: string,
  institution: string | null,
): Promise<void> {
  await clearBankIdentityOnRelink(db, accountId, externalAccountId);
  await restartHistoryImportOnRelink(db, accountId, externalAccountId);
  await db.query(
    'UPDATE accounts SET connection_id = $2, external_account_id = $3, institution = $4 WHERE id = $1',
    [accountId, connectionId, externalAccountId, institution],
  );
}

export async function getAccountBudgetClosed(db: Queryable, accountId: string) {
  const accResult = await db.query<{
    budget_id: string;
    closed: boolean;
  }>('SELECT budget_id, closed FROM accounts WHERE id = $1', [accountId]);
  return accResult.rows[0];
}

/** Mark every live, not-yet-reconciled row of the account reconciled. */
/** Scheduled rows are left alone: the bank has not seen them. */
export async function reconcileAccountTransactions(db: Queryable, accountId: string): Promise<void> {
  await db.query(
    "UPDATE transactions SET cleared = 'reconciled' WHERE account_id = $1 AND deleted = false AND NOT upcoming AND cleared <> 'reconciled'",
    [accountId],
  );
}

/** What the live rows (not deleted, not upcoming) add up to, milliunits; reconciled counts as cleared. */
export async function ledgerSums(db: Queryable, accountId: string): Promise<{ cleared: number; uncleared: number }> {
  const { rows } = await db.query<{ cleared: string; uncleared: string }>(
    `SELECT COALESCE(SUM(amount) FILTER (WHERE cleared <> 'uncleared'), 0) AS cleared,
            COALESCE(SUM(amount) FILTER (WHERE cleared = 'uncleared'), 0) AS uncleared
       FROM transactions WHERE account_id = $1 AND NOT deleted AND NOT upcoming`,
    [accountId],
  );
  return { cleared: Number(rows[0]!.cleared), uncleared: Number(rows[0]!.uncleared) };
}

/** The row that takes an account's transactions to a stated balance: on a reconcile, or before the account is closed. */
export async function insertAdjustment(
  db: Queryable,
  budgetId: string,
  accountId: string,
  payeeId: string,
  diffMilli: number,
  cleared: 'cleared' | 'reconciled',
  date: string,
): Promise<void> {
  await db.query(
    `INSERT INTO transactions
          (budget_id, account_id, date, payee_id, category_id, memo, amount, cleared, approved, repeat, deleted)
         VALUES ($1, $2, $6, $3, NULL, 'auto', $4, $5, true, 'never', false)`,
    [budgetId, accountId, payeeId, diffMilli, cleared, date],
  );
}

export async function setBalances(db: Queryable, accountId: string, cleared: number, uncleared: number): Promise<void> {
  await db.query('UPDATE accounts SET cleared_balance = $1, uncleared_balance = $2 WHERE id = $3', [cleared, uncleared, accountId]);
}

export async function setReconciledBalances(db: Queryable, accountId: string, cleared: number, uncleared: number): Promise<void> {
  await db.query('UPDATE accounts SET cleared_balance = $1, uncleared_balance = $2, last_reconciled_at = NOW() WHERE id = $3', [
    cleared,
    uncleared,
    accountId,
  ]);
}

export async function lockLiveAccount(db: Queryable, accountId: string) {
  return (
    await db.query<{ budget_id: string; closed: boolean; name: string; transfer_payee_id: string | null }>(
      'SELECT budget_id, closed, name, transfer_payee_id FROM accounts WHERE id = $1 AND deleted = false FOR UPDATE',
      [accountId],
    )
  ).rows[0];
}

export async function softDeleteAccountTransactions(db: Queryable, accountId: string): Promise<void> {
  await db.query('UPDATE transactions SET deleted = true WHERE account_id = $1 AND deleted = false', [accountId]);
}

/** Retire repeat rules homed on the account or targeting its transfer payee, with what they had planned in other accounts. */
export async function retireAccountRepeatRules(db: Queryable, accountId: string, transferPayeeIds: readonly string[]): Promise<void> {
  await db.query(
    `WITH retired AS (
       UPDATE txn_repeat_rules SET deleted = true
        WHERE deleted = false AND (account_id = $1 OR payee_id = ANY($2::text[]))
        RETURNING id)
     UPDATE transactions SET deleted = true WHERE repeat_rule_id IN (SELECT id FROM retired) AND upcoming AND NOT deleted`,
    [accountId, transferPayeeIds],
  );
}

export async function zeroAndDeleteAccount(db: Queryable, accountId: string): Promise<void> {
  await db.query('UPDATE accounts SET cleared_balance = 0, uncleared_balance = 0, deleted = true WHERE id = $1', [
    accountId,
  ]);
}

/**
 * Clear the account label from every plan row that names the account. A delete
 * is a soft delete, so the FK's `on delete set null` never fires; a label whose
 * account vanished would otherwise read as a dangling id.
 */
export async function clearAccountLabels(db: Queryable, accountId: string): Promise<void> {
  await db.query('UPDATE categories SET account_id = NULL WHERE account_id = $1', [accountId]);
  await db.query('UPDATE category_groups SET account_id = NULL WHERE account_id = $1', [accountId]);
}
