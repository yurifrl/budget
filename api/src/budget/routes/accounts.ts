import type { PoolClient } from 'pg';

import { pool, withTransaction, type Queryable } from '../../core/db';
import { implement } from '../../core/operation';
import { HttpError } from '../../core/validate';
import { accountIdentityGet, accountIdentitySet, accountsCreate, accountsDelete, accountsList, accountsReconcile, accountsUpdate } from '@shared/contracts/budget';
import type { AccountType } from '@shared/contracts/budget/schemas';
import { accountGroupForType } from '@shared/domain/account-group';
import { SYSTEM_RECONCILIATION_PAYEE } from '@shared/domain/category-needs';
import { saveIdentityByUser } from '../domain/account-identity';
import { repairCardPayments } from '../domain/card-payments';
import { ensureTransferPayee, renameTransferPayee, transferPayeeIdsOf } from '../domain/transfer-payees';
import { toPersonRef } from '../../user';
import { findUserConnection } from '../../connections';
import { isBudgetMember } from '../ownership';
import { budgetRouter } from '../router';
import { getAccountIdentity, lockIdentityThenAccount } from '../store/account-identity';
import * as accountsStore from '../store/accounts';
import { dropMissedOccurrences } from '../store/repeat-rules';
import { lockBudgetImportWritesWithin, syncRunning, withApplyLockTimeout } from '../store/rename-apply';
import { withPersonWrite } from '../store/person-write';
import { settledBalance, type PendingRow } from '../domain/settled-balance';
import { findOrCreatePayeeByName, repointLiveTransactionsPayee, retireTransferPayee } from '../store/payees';

/** Debt types mirror a negative balance at creation (YNAB starts loans at the amount owed). */
const DEBT_TYPES: Partial<Record<AccountType, true>> = {
  otherLiability: true,
  mortgage: true,
  autoLoan: true,
  studentLoan: true,
  personalLoan: true,
  medicalDebt: true,
  otherDebt: true,
};

/** 400 unless `userId` (non-null) is a member of the account's budget. */
async function assertMemberOrShared(
  client: Parameters<typeof isBudgetMember>[2],
  budgetId: string,
  userId: string | null | undefined,
): Promise<void> {
  if (userId == null) return;
  if (!(await isBudgetMember(budgetId, userId, client))) {
    throw new HttpError(400, 'user_id is not a member of this budget', 'member_not_in_budget');
  }
}

/**
 * 409 `account_name_exists` when another OPEN account of the budget has this
 * name (case- and space-insensitive). Closed and deleted accounts never block.
 *
 * Concurrency without a unique index (the database is shared with another
 * app): the check runs in the caller's transaction after taking a row lock on
 * the budget, so two creates/renames of one budget run one after the other,
 * and the second one sees the first one's committed row.
 */
async function assertOpenAccountNameFree(
  client: Queryable,
  budgetId: string,
  name: string,
  exceptAccountId: string | null,
): Promise<void> {
  if (!(await accountsStore.lockBudgetRow(client, budgetId))) throw new HttpError(404, 'budget not found');
  const other = await accountsStore.findOpenAccountNamed(client, budgetId, name, exceptAccountId);
  if (other) {
    throw new HttpError(409, `An open account named "${other.name}" already exists. Choose a different name.`, 'account_name_exists', {
      name: other.name,
    });
  }
}

/**
 * YNAB parity: a card account owns a payment category (same name) in the
 * budget's Credit Card Payments group, no money assigned (spec P8). The card
 * was inserted in this transaction, so the repair sees it: it adopts a group
 * the imported plan already has, or creates the standard one.
 */
async function ensureCardPaymentCategory(client: Queryable, budgetId: string): Promise<void> {
  await repairCardPayments(client, budgetId, { apply: true });
}

const createAccount = implement(
  accountsCreate,
  async (_c, { budget_id, name, type, on_budget, balance, user_id, currency, date }) => {
    const accountId = await withTransaction(pool, async (client) => {
      if (!(await accountsStore.budgetExists(client, budget_id))) throw new HttpError(404, 'budget not found');

      await assertMemberOrShared(client, budget_id, user_id);
      await assertOpenAccountNameFree(client, budget_id, name, null);

      // Open accounts start with an explicit positive/negative opening transaction,
      // so keep the stored balances at 0 and let that transaction carry the amount.
      const accountId = await accountsStore.insertAccount(client, {
        budgetId: budget_id,
        name,
        type,
        accountGroup: accountGroupForType(type),
        onBudget: on_budget,
        userId: user_id ?? null,
        currency: currency ?? null,
      });
      // Every account gets its "Transfer : <name>" payee so it shows up in the
      // register's Payments and Transfers list and can be a transfer target.
      await ensureTransferPayee(client, budget_id, accountId, name);
      if (type === 'creditCard' && on_budget) await ensureCardPaymentCategory(client, budget_id);

      if (balance !== 0) {
        // Positive opening balance = inflow; debt types flip the sign so the
        // account starts at the amount owed (balance is stated |balance|).
        const deltaMilli = DEBT_TYPES[type] ? -balance : balance;
        const payeeId = await findOrCreatePayeeByName(client, budget_id, 'Starting Balance');
        await accountsStore.insertOpeningBalanceTransaction(client, budget_id, accountId, payeeId, deltaMilli, bookingDay(date));
        await accountsStore.setUnclearedBalance(client, accountId, deltaMilli);
      }

      return accountId;
    });
    // Read back after COMMIT (as before the withTransaction refactor).
    return accountWithSettled(pool, budget_id, await accountsStore.getAccount(pool, accountId));
  },
);

/** The day of a row booked here: the person's, which the app sends, else the UTC day, as for a transaction added without one. */
const bookingDay = (sent: string | undefined): string => sent ?? new Date().toISOString().slice(0, 10);

const adjustmentPayee = (client: PoolClient, budgetId: string) => findOrCreatePayeeByName(client, budgetId, SYSTEM_RECONCILIATION_PAYEE);

/**
 * Take the account, which the caller has locked, to `stated` with a row for the difference. The difference is to its
 * transactions, as on a reconcile, so a balance that was typed by hand is gone afterwards.
 */
async function adjustToBalance(client: PoolClient, budgetId: string, accountId: string, stated: number, day: string): Promise<void> {
  const { cleared, uncleared } = await accountsStore.ledgerSums(client, accountId);
  const diff = stated - cleared - uncleared;
  if (diff !== 0) await accountsStore.insertAdjustment(client, budgetId, accountId, await adjustmentPayee(client, budgetId), diff, 'cleared', day);
  await accountsStore.setBalances(client, accountId, cleared + diff, uncleared);
}

const updateAccount = implement(
  accountsUpdate,
  async (c, { id: accountId, budget_id, name, note, closed, working_balance, link, user_id, currency, date }) => {
    const user = c.get('user');
    if (!user) throw new HttpError(401, 'unauthorized');
    await withTransaction(pool, async (client) => {
      let acc = await accountsStore.getAccountForUpdateCheck(client, accountId);
      // A new name, a reopen, a link and closing with a balance also lock the budget, payees or the connection, which a sync does
      // in another order.
      const alsoLocks =
        link !== undefined || (name !== undefined && name !== acc?.name) || (acc?.closed && closed === false) || (closed === true && working_balance !== undefined);
      if (acc?.budget_id === budget_id && alsoLocks) {
        await lockBudgetImportWritesWithin(client, [budget_id]);
        await lockIdentityThenAccount(client, accountId);
        acc = await accountsStore.getAccountForUpdateCheck(client, accountId);
      }
      // Scope every write by the budget in the body — same cross-budget guard
      // the reconcile route uses.
      if (!acc || acc.budget_id !== budget_id) {
        throw new HttpError(404, 'account not found');
      }

      // Closed accounts are immutable (YNAB parity): field edits are rejected
      // until the request reopens the account (closed === false). Reopen may
      // carry the same fields — that is the documented one-save reopen.
      const isClosed = acc.closed;
      const mutatesFields =
        name !== undefined ||
        note !== undefined ||
        working_balance !== undefined ||
        user_id !== undefined ||
        currency !== undefined ||
        link !== undefined;
      if (isClosed && closed !== false && mutatesFields) {
        throw new HttpError(409, 'account is closed — reopen it to make changes', 'account_closed_edit');
      }

      // A rename, or a reopen, must not leave two open accounts with one name.
      // An unchanged name (the editor re-sends it) and an existing duplicate
      // that only has other fields edited or is closed are left alone.
      const staysOpen = closed === undefined ? !isClosed : !closed;
      const renamed = name !== undefined && name !== acc.name;
      const reopened = isClosed && closed === false;
      if (staysOpen && (renamed || reopened)) {
        await assertOpenAccountNameFree(client, budget_id, name ?? acc.name, accountId);
      }

      // Working-balance edit is an OVERRIDE, not a ledger operation (product
      // decision): the balance is set directly, no adjustment entry is booked.
      // The delta lands in the uncleared bucket — the balance stays unverified
      // until reconciled, and future ledger deltas keep applying on top.
      // Not when the same request closes the account: the person is told that an adjustment is created, and without one the
      // money stays in the transactions, so in Ready to Assign, of an account that shows zero (budget-alb2).
      if (working_balance !== undefined && closed === true) {
        await adjustToBalance(client, budget_id, accountId, working_balance, bookingDay(date));
      } else if (working_balance !== undefined) {
        const current = await accountsStore.lockAccountBalances(client, accountId);
        const workingMilli = Number(current.cleared_balance) + Number(current.uncleared_balance);
        const diff = working_balance - workingMilli;
        if (diff !== 0) {
          await accountsStore.addToUnclearedBalance(client, accountId, diff);
        }
      }

      if (closed !== undefined) {
        // account_group tracks the closed state.
        await accountsStore.setAccountClosed(client, accountId, closed);
        // Its repeat rules, and those into it, go on from today.
        if (reopened) await dropMissedOccurrences(client, accountId, bookingDay(date));
      }

      if (name !== undefined && name !== acc.name && acc.type === 'creditCard' && acc.on_budget) {
        // Keep the name-linked payment category in step (live, in the CCP group, no clash).
        await accountsStore.renameCardPaymentCategory(client, budget_id, acc.name, name);
      }

      if (name !== undefined || note !== undefined) {
        await accountsStore.setAccountNameNote(client, accountId, name ?? null, note ?? null);
        // The account's transfer payee follows its name, in this transaction.
        if (name !== undefined && name !== acc.name) {
          const renamed = await renameTransferPayee(client, budget_id, accountId);
          // Nothing else was touched; the repair script folds the colliding payee later.
          if (renamed.collision || renamed.inconsistent) {
            console.warn(`[transfer-payee] account ${accountId} of budget ${budget_id}: ${JSON.stringify(renamed)}`);
          }
        }
      }

      if (user_id !== undefined) {
        await assertMemberOrShared(client, budget_id, user_id);
        await accountsStore.setAccountUser(client, accountId, user_id);
      }

      // Currency is a label (G1): stored as given, no amounts are converted.
      if (currency !== undefined) {
        await accountsStore.setAccountCurrency(client, accountId, currency);
      }

      if (link !== undefined) {
        if (link.connectionId == null) {
          // Unlink: the account stays, it just loses its bank link.
          await accountsStore.unlinkAccount(client, accountId);
        } else {
          if (!link.externalAccountId) {
            throw new HttpError(400, 'link.externalAccountId is required when linking');
          }
          // The caller's own connection only: another user's connection id is
          // indistinguishable from a bogus one — 404 either way.
          const conn = await findUserConnection(client, link.connectionId, user.id);
          if (!conn) throw new HttpError(404, 'connection not found');
          // Strict 1:1: an upstream account may back only one budget account
          // (the accounts_link_unique index is the backstop — this check gives the 409).
          if (await accountsStore.findOtherAccountLinkedTo(client, accountId, link.connectionId, link.externalAccountId)) {
            throw new HttpError(409, `that bank account is already linked to another budget account`, 'bank_account_already_linked');
          }
          await accountsStore.linkAccount(
            client,
            accountId,
            link.connectionId,
            link.externalAccountId,
            link.institution ?? conn.institution,
          );
        }
      }

      return accountId;
    });
    // Read back after COMMIT (as before the withTransaction refactor).
    return accountWithSettled(pool, budget_id, await accountsStore.getAccount(pool, accountId));
  },
);

/** The identity of a live account of the budget, or 404. */
async function accountIdentity(db: Queryable, budgetId: string, accountId: string) {
  const identity = await getAccountIdentity(db, budgetId, accountId);
  if (!identity) throw new HttpError(404, 'account not found');
  return identity;
}

const getIdentity = implement(accountIdentityGet, (_c, { id, budget_id }) => accountIdentity(pool, budget_id, id));

const IDENTITY_FIELD_OF = {
  document: 'document',
  bank_code: 'bank',
  branch: 'branch',
  account_number: 'accountNumber',
  holder_name: 'holderName',
} as const;

const setIdentity = implement(
  accountIdentitySet,
  (_c, { id, budget_id, document, bank_code, branch, account_number, holder_name, use_bank }) =>
    withTransaction(pool, (client) =>
      withApplyLockTimeout(
        client,
        async () => {
          // Read without a lock: a sync holds the identity row and then asks for the account's, so taking the
          // account first here would be a deadlock.
          const account = await accountsStore.getAccountBudgetClosed(client, id);
          await accountIdentity(client, budget_id, id);
          if (account?.closed) throw new HttpError(409, 'account is closed — reopen it to make changes', 'account_closed_edit');
          await saveIdentityByUser(
            client,
            budget_id,
            id,
            { document, bank: bank_code, branch, accountNumber: account_number, holderName: holder_name },
            use_bank?.map((field) => IDENTITY_FIELD_OF[field]),
          );
          return accountIdentity(client, budget_id, id);
        },
        syncRunning,
      ),
    ),
);

const reconcileAccount = implement(
  accountsReconcile,
  async (_c, { id: accountId, budget_id, stated_balance, reconcile_all, date }) => {
    return withPersonWrite(pool, async (client) => {
      const acc = await accountsStore.getAccountBudgetClosed(client, accountId);
      // The account must exist AND belong to the budget in the request body;
      // otherwise the payee/adjustment rows below would be written cross-budget.
      if (!acc || acc.budget_id !== budget_id) {
        throw new HttpError(404, 'account not found');
      }
      // Closed accounts are immutable — balances can no longer change.
      if (acc.closed) {
        throw new HttpError(409, 'account is closed — reopen it to reconcile', 'account_closed_reconcile');
      }

      // YNAB's "Yes": the on-screen balance already matches the bank, so every
      // row — pending ones included — is known-good. Lock everything as
      // reconciled with no adjustment; the balance columns just fold the
      // uncleared remainder into cleared (totals unchanged).
      if (reconcile_all) {
        await accountsStore.reconcileAccountTransactions(client, accountId);
        const stored = await accountsStore.lockAccountBalances(client, accountId);
        // A row that arrived since the statement above (a sync's) is still uncleared.
        const { uncleared } = await accountsStore.ledgerSums(client, accountId);
        await accountsStore.setReconciledBalances(client, accountId, Number(stored.cleared_balance) + Number(stored.uncleared_balance) - uncleared, uncleared);
        return;
      }

      // The stated balance is what the user has in the account: the target
      // WORKING balance (cleared + uncleared). Diff against the real ledger sum
      // (same live-row filter as recomputeAccountBalances; split legs are
      // separate rows that carry no amount into the sum) so a stale cache or a
      // working-balance override (no ledger row) is absorbed by the adjustment.
      //
      // Payee, rows, then the account's lock, and only then the sum that counts: a sync or an edit that finished while this
      // waited is in it, and one still running adds its own change to the balance after this one.
      const before = await accountsStore.ledgerSums(client, accountId);
      let payeeId = before.cleared + before.uncleared === stated_balance ? null : await adjustmentPayee(client, budget_id);
      await accountsStore.reconcileAccountTransactions(client, accountId);
      await accountsStore.lockAccountBalances(client, accountId);
      const { cleared, uncleared } = await accountsStore.ledgerSums(client, accountId);
      const diff = stated_balance - cleared - uncleared;
      if (diff !== 0) {
        payeeId ??= await adjustmentPayee(client, budget_id);
        await accountsStore.insertAdjustment(client, budget_id, accountId, payeeId, diff, 'reconciled', bookingDay(date));
      }
      await accountsStore.setReconciledBalances(client, accountId, cleared + diff, uncleared);
    });
  },
);

/**
 * DELETE /accounts/:id — delete a closed account and every transaction it
 * ever held. Soft-delete (`deleted` flags) so restores stay possible;
 * the account vanishes from GET / (deleted = false) and its transfer payee
 * is retired with it.
 *
 * Peer transfer legs in other accounts stay (the money really left them) and
 * are re-pointed from the dead "Transfer : <name>" payee to a plain payee
 * named after the deleted account, so Ready-to-Assign math keeps treating
 * them as internal moves once the name no longer resolves as a transfer.
 * Balances are zeroed server-side — they already absorb every live row, so
 * zeroing is the exact reverse; no client delta contract like
 * DELETE /transactions/:id.
 */
const deleteAccount = implement(accountsDelete, async (_c, { id: accountId, budget_id: budgetId }) => {
  return withPersonWrite(pool, async (client) => {
    const acc = await accountsStore.lockLiveAccount(client, accountId);
    if (!acc || acc.budget_id !== budgetId) throw new HttpError(404, 'account not found');
    if (!acc.closed) throw new HttpError(409, 'account must be closed before it can be deleted', 'account_must_be_closed_first');

    // Splits ride on the parent's deleted flag on read; soft-deleting the
    // parents suffices. Upcoming rows are ordinary transactions (repeat-rule
    // materializations) — they ride along and are never balance-moving, so
    // zeroing the account covers every bucket.
    await accountsStore.softDeleteAccountTransactions(client, accountId);

    // Repeat rules pointed at the account — as their home account or as the
    // target of a recurring transfer — would re-materialize rows into/for a
    // deleted account on their next tick. Retire them with it; their (already
    // soft-deleted) occurrences keep the rule reference via the FK, so rules
    // are flagged, never hard-deleted.
    // The payees to retire are the ones that point at THIS account (and its own
    // pointer when that payee is not another account's): with two accounts of one
    // name, a bad pointer must never retire the other account's payee.
    const transferPayeeIds = await transferPayeeIdsOf(client, budgetId, accountId, acc.transfer_payee_id);
    await accountsStore.retireAccountRepeatRules(client, accountId, transferPayeeIds);

    await accountsStore.zeroAndDeleteAccount(client, accountId);

    // The label lives on plan rows, so a deleted account would leave a label
    // pointing at a row no read returns (delete is soft, so the FK never fires).
    await accountsStore.clearAccountLabels(client, accountId);

    // Re-point surviving transfer legs to a plain payee named after the
    // deleted account (find-or-create, same mechanic as reconciliation's),
    // then retire the transfer payee — nothing live references it anymore and
    // a dangling "Transfer : <name>" would linger in Manage Payees.
    const plain = await findOrCreatePayeeByName(client, budgetId, acc.name);
    for (const payeeId of transferPayeeIds) {
      await repointLiveTransactionsPayee(client, payeeId, plain);
      await retireTransferPayee(client, payeeId);
    }
  });
});

/**
 * Account rows as the contract carries them: the stored columns plus
 * `settled_balance`, the bank's own figure — cleared plus the pending rows the
 * bank has already committed (`domain/settled-balance`). One pending query
 * covers every row, so even a list costs one extra round trip.
 *
 * The field is set only for an account with a live bank link: no bank behind
 * the account means no bank figure, so the working balance is the whole truth
 * and the field is left off (`undefined`) rather than faked as that balance —
 * the client tells the two apart.
 */
async function withSettledBalance<R extends accountsStore.AccountDbRow>(
  db: Queryable,
  budgetId: string,
  rows: readonly R[],
): Promise<(R & { settled_balance?: number })[]> {
  const pending = await accountsStore.listPendingCommitRows(
    db,
    budgetId,
    rows.map((row) => row.id),
  );
  const byAccount = new Map<string, PendingRow[]>();
  for (const row of pending) {
    const item: PendingRow = {
      amount: row.amount,
      transferred: row.transferred,
      fromBank: row.from_bank,
      peerFromBank: row.peer_from_bank,
      installment: row.installment,
    };
    const bag = byAccount.get(row.account_id);
    if (bag) bag.push(item);
    else byAccount.set(row.account_id, [item]);
  }
  return rows.map((row) => ({
    ...row,
    ...(row.connection_id === null
      ? {}
      : { settled_balance: settledBalance(row.cleared_balance, byAccount.get(row.id) ?? []) }),
  }));
}

/** One account row with its `settled_balance` (see `withSettledBalance`). */
async function accountWithSettled(db: Queryable, budgetId: string, row: accountsStore.AccountDbRow | undefined) {
  if (!row) return row;
  const [decorated] = await withSettledBalance(db, budgetId, [row]);
  return decorated;
}

export const operations = [
  implement(accountsList, async (_c, { budget_id }) => {
    // linked_by: whoever owns the bank connection behind a linked account — a
    // budget member's name/email/avatar only, never the connection itself
    // (connections stay owner-scoped).
    const rows = await accountsStore.listAccountsWithLinker(pool, budget_id);
    const withLinks = rows.map(({ ref_user_id, ref_name, ref_email, avatar_seed, avatar_image_version, ...account }) => ({
      ...account,
      linked_by: toPersonRef({ ref_user_id, ref_name, ref_email, avatar_seed, avatar_image_version }),
    }));
    return withSettledBalance(pool, budget_id, withLinks);
  }),
  createAccount,
  updateAccount,
  getIdentity,
  setIdentity,
  reconcileAccount,
  deleteAccount,
];

export default budgetRouter('/accounts', operations);
