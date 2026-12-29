/**
 * POST /budgets/restore?budget_id=<id> — budget restore (budget backup).
 *
 * `sections` ('plan' | 'register', default both) limits what is replaced; see
 * domain/restore-scope.ts for how the two sections depend on each other.
 * The text below describes the default, full restore.
 *
 * The client uploads a parsed budget backup payload: the restore wipes every
 * budget-scoped data table (accounts, category groups/categories, payees,
 * transactions, splits, assignments, notes, targets, repeat rules) and
 * re-creates the payload inside one transaction. Indexes in the payload
 * (groupIndex / categoryIndex / accountIndex / categoryIndex / transferPeerIndex)
 * resolve against the order the payload itself declares.
 *
 * Money arrives as MILLIUNITS (format_version 2), like storage.
 * Balance columns on accounts (cleared/uncleared) are a delta-maintained
 * cache that the backup does not carry; they are recomputed from the restored
 * transactions before commit (recomputeAccountBalances).
 *
 * Card-payment setup travels in the payload (`cardPaymentGroupIndexes`, and
 * each account's `type`); a payload written before those keys existed still
 * restores, and the repair in domain/card-payments.ts then flags the group the
 * restored cards' categories name.
 */

import { pool } from '../../core/db';
import { implement } from '../../core/operation';
import { HttpError, errorResponse } from '../../core/validate';
import type { IdentityUser } from '../../user';
import { budgetRestore } from '@shared/contracts/budget';
import { TRANSFER_PAYEE_RE } from '@shared/domain/transfers';
import { identityFromBackup } from '../domain/account-identity';
import { repairCardPayments } from '../domain/card-payments';
import { matchCategoryIds, restoreScope } from '../domain/restore-scope';
import { ensureTransferPayee } from '../domain/transfer-payees';
import { recomputeAccountBalances } from '../domain/transactions';
import { isBudgetMember, isBudgetOwner } from '../ownership';
import { budgetRouter } from '../router';
import { insertAccountIdentity } from '../store/account-identity';
import { withImportLock } from '../store/rename-apply';
import { liveAccountIdsByName } from '../store/accounts';
import {
  budgetExists,
  insertRestoredAccount,
  insertRestoredAssignment,
  insertRestoredBundle,
  insertRestoredCategory,
  insertRestoredGroup,
  insertRestoredTransaction,
  listCategoryKeys,
  linkRestoredTransferPeer,
  relinkCategoryLinks,
  setRestoredCategoryAccount,
  setRestoredGroupAccount,
  snapshotCategoryLinks,
  upsertRestoredPayee,
  wipeBudgetData,
  wipePlanData,
  wipeRegisterData,
} from '../store/restore';
import { newId } from '@shared/id';

// Restore means "replace everything with mine": every incoming row is approved.
// Flags arrive as '' | color | free label — the storage split is flag_color for
// colors, flag_name for labels, NULL for ''.
const FLAG_COLORS: Record<string, true> = {
  red: true,
  orange: true,
  yellow: true,
  green: true,
  blue: true,
  purple: true,
};
const isFlagColor = (flag: string): boolean => flag in FLAG_COLORS;

export const operations = [
  implement(budgetRestore, async (c, { budget_id: budgetId, ...input }) => {
    const { sections, ...payload } = input;
    const scope = restoreScope(sections);
    const user: IdentityUser | undefined = c.get('user');
    if (!user) return errorResponse(c, 401, 'unauthorized');
    if (!(await isBudgetOwner(user.id, budgetId))) return errorResponse(c, 404, 'not found');

    // A sync that runs next to it would write rows of accounts this removes: one of the two waits.
    return withImportLock(pool, budgetId, async (client) => {
      // Budget must exist (the owner check above already proved it).
      if (!(await budgetExists(client, budgetId))) throw new HttpError(404, 'budget not found');

      // Wipe only what the scope replaces. A plan-only restore first remembers
      // which category (group+name) each surviving register row used.
      if (scope.plan && scope.register) await wipeBudgetData(client, budgetId);
      else if (scope.plan) {
        await snapshotCategoryLinks(client, budgetId);
        await wipePlanData(client, budgetId);
      } else {
        await wipeRegisterData(client, budgetId);
      }

      // Register-only: the plan stays, payload categories only name the targets.
      const matchedCategoryIds = scope.plan
        ? null
        : matchCategoryIds(payload.groups, payload.categories, await listCategoryKeys(client, budgetId));

      // ---- category groups --------------------------------------------------
      const groupIds = payload.groups.map(() => newId());
      const cardPaymentGroups = new Set(payload.cardPaymentGroupIndexes ?? []);
      for (const index of cardPaymentGroups) {
        if (index >= payload.groups.length) {
          throw new HttpError(400, `cardPaymentGroupIndexes: ${index} out of range`, 'invalid_backup');
        }
      }
      for (let i = 0; scope.plan && i < payload.groups.length; i++) {
        await insertRestoredGroup(client, groupIds[i], budgetId, payload.groups[i], i, cardPaymentGroups.has(i));
      }

      // A backup may come from another budget: a person who is not a member of
      // THIS budget is dropped back to Shared (null) rather than rejected.
      const memberOk = new Map<string, boolean>();
      async function personFor(userId: string | null | undefined): Promise<string | null> {
        if (!userId) return null;
        if (!memberOk.has(userId)) memberOk.set(userId, await isBudgetMember(budgetId, userId, client));
        return memberOk.get(userId) ? userId : null;
      }

      // ---- bundles -----------------------------------------------------------
      const bundles = scope.plan ? (payload.bundles ?? []) : [];
      const bundleIds = bundles.map(() => newId());
      for (let i = 0; i < bundles.length; i++) {
        if (bundles[i].groupIndex >= payload.groups.length) {
          throw new HttpError(400, `bundle ${i}: groupIndex ${bundles[i].groupIndex} out of range`, 'invalid_backup');
        }
        await insertRestoredBundle(client, bundleIds[i], budgetId, groupIds[bundles[i].groupIndex], bundles[i].name);
      }

      // ---- categories --------------------------------------------------------
      const categoryIds = payload.categories.map(() => newId());
      for (let i = 0; scope.plan && i < payload.categories.length; i++) {
        const cat = payload.categories[i];
        if (cat.groupIndex >= payload.groups.length) {
          throw new HttpError(400, `category ${i}: groupIndex ${cat.groupIndex} out of range`, 'invalid_backup');
        }
        const bundleIndex = cat.bundleIndex ?? null;
        if (bundleIndex !== null && (bundleIndex >= bundles.length || bundles[bundleIndex].groupIndex !== cat.groupIndex)) {
          throw new HttpError(400, `category ${i}: bundleIndex ${bundleIndex} is out of range or in another group`, 'invalid_backup');
        }
        await insertRestoredCategory(client, {
          id: categoryIds[i],
          budgetId,
          groupId: groupIds[cat.groupIndex],
          name: cat.name,
          sortOrder: i,
          hidden: cat.hidden ?? false,
          userId: await personFor(cat.userId),
          bundleId: bundleIndex === null ? null : bundleIds[bundleIndex],
        });
      }

      // ---- accounts ----------------------------------------------------------
      const accountIds = payload.accounts.map(() => newId());
      for (let i = 0; scope.register && i < payload.accounts.length; i++) {
        await insertRestoredAccount(
          client,
          accountIds[i],
          budgetId,
          payload.accounts[i].name,
          await personFor(payload.accounts[i].userId),
          payload.accounts[i].currency ?? null,
          payload.accounts[i].type ?? 'checking',
          payload.accounts[i].note ?? null,
        );
        const backupIdentity = payload.accounts[i].identity;
        if (backupIdentity) {
          const identity = identityFromBackup(backupIdentity);
          if (!identity) throw new HttpError(400, `account ${i}: identity cannot be read`, 'invalid_backup');
          await insertAccountIdentity(client, budgetId, accountIds[i], identity);
        }
        // Every restored account gets its own transfer payee, by id: two
        // accounts with the same name each keep theirs.
        await ensureTransferPayee(client, budgetId, accountIds[i], payload.accounts[i].name);
      }

      // ---- account labels ----------------------------------------------------
      // A plan row names its account label by an index into `accounts`. A full
      // restore just inserted those accounts, so the index is the id. A
      // plan-only restore keeps the budget's own accounts (the payload ones are
      // not created), so the index resolves BY NAME there: an unknown or
      // ambiguous name drops the label, like a person who is not a member,
      // instead of failing the restore.
      const accountsByName = !scope.register && scope.plan ? await liveAccountIdsByName(client, budgetId) : null;
      async function labelAccountFor(index: number | null | undefined, where: string): Promise<string | null> {
        if (index === null || index === undefined) return null;
        if (index >= payload.accounts.length) {
          throw new HttpError(400, `${where}: accountIndex ${index} out of range`, 'invalid_backup');
        }
        if (accountsByName === null) return accountIds[index];
        return accountsByName.get(payload.accounts[index].name) ?? null;
      }

      const groupAccounts = payload.groupAccounts ?? [];
      for (let i = 0; scope.plan && i < groupIds.length; i++) {
        await setRestoredGroupAccount(client, groupIds[i], await labelAccountFor(groupAccounts[i], `group ${i}`));
      }
      for (let i = 0; scope.plan && i < categoryIds.length; i++) {
        await setRestoredCategoryAccount(
          client,
          categoryIds[i],
          await labelAccountFor(payload.categories[i].accountIndex, `category ${i}`),
        );
      }

      // ---- payees ------------------------------------------------------------
      // Resolve-or-create by trimmed name, deduplicated within the payload.
      // Mirrors the app's per-account "Transfer : <name>" payee convention so
      // transfer rows keep their picker entry.
      const payeeIdByName = new Map<string, string>();
      async function payeeFor(name: string): Promise<string | null> {
        const key = name.trim();
        if (key === '') return null;
        const known = payeeIdByName.get(key);
        if (known) return known;
        const id = await upsertRestoredPayee(client, newId(), budgetId, key);
        payeeIdByName.set(key, id);
        return id;
      }

      // ---- transactions ------------------------------------------------------
      // Amounts: signed milliunits. Peer indexes resolve after the batch so the
      // two legs of a transfer link regardless of insert order.
      const transactions = scope.register ? payload.transactions : [];
      const txnIds = transactions.map(() => newId());
      let uncategorized = 0;
      for (let i = 0; i < transactions.length; i++) {
        const txn = transactions[i];
        if (txn.accountIndex >= payload.accounts.length) {
          throw new HttpError(400, `transaction ${i}: accountIndex ${txn.accountIndex} out of range`, 'invalid_backup');
        }
        if (txn.categoryIndex !== null && txn.categoryIndex >= payload.categories.length) {
          throw new HttpError(400, `transaction ${i}: categoryIndex ${txn.categoryIndex} out of range`, 'invalid_backup');
        }
        if (txn.transferPeerIndex !== null && txn.transferPeerIndex >= payload.transactions.length) {
          throw new HttpError(400, `transaction ${i}: transferPeerIndex ${txn.transferPeerIndex} out of range`, 'invalid_backup');
        }

        // A transfer leg whose payee is empty or reads "Transfer : <name>" takes
        // the PEER account's transfer payee, by account (not by name: accounts
        // may share a name).
        const peerAccountIndex =
          txn.transferPeerIndex !== null ? payload.transactions[txn.transferPeerIndex].accountIndex : null;
        const payeeId =
          peerAccountIndex !== null && (txn.payee === '' || TRANSFER_PAYEE_RE.test(txn.payee))
            ? await ensureTransferPayee(client, budgetId, accountIds[peerAccountIndex])
            : await payeeFor(txn.payee);

        // Restored accounts are all on budget: a transfer leg carries no category.
        const categoryId =
          txn.categoryIndex === null || txn.transferPeerIndex !== null
            ? null
            : matchedCategoryIds
              ? matchedCategoryIds[txn.categoryIndex]
              : categoryIds[txn.categoryIndex];
        if (matchedCategoryIds && txn.categoryIndex !== null && txn.transferPeerIndex === null && categoryId === null) uncategorized++;

        const flag = txn.flag === '' ? null : txn.flag;
        await insertRestoredTransaction(client, {
          id: txnIds[i],
          budgetId,
          accountId: accountIds[txn.accountIndex],
          date: txn.date,
          amount: txn.inflow - txn.outflow,
          payeeId,
          categoryId,
          memo: txn.memo,
          cleared: txn.cleared,
          flagColor: isFlagColor(txn.flag) ? flag : null,
          flagName: isFlagColor(txn.flag) ? null : flag,
          reconciliationTransfer: txn.reconciliationTransfer ?? false,
        });
      }
      for (let i = 0; i < transactions.length; i++) {
        const peer = transactions[i].transferPeerIndex;
        if (peer === null) continue;
        if (transactions[peer].transferPeerIndex !== i) {
          throw new HttpError(400, `transaction ${i}: transferPeerIndex ${peer} is not mutual`, 'invalid_backup');
        }
        await linkRestoredTransferPeer(client, txnIds[i], txnIds[peer], accountIds[transactions[peer].accountIndex]);
      }

      // ---- assignments -------------------------------------------------------
      const assignments = scope.plan ? payload.assignments : [];
      for (const assignment of assignments) {
        if (assignment.categoryIndex >= payload.categories.length) {
          throw new HttpError(400, `assignment: categoryIndex ${assignment.categoryIndex} out of range`, 'invalid_backup');
        }
        await insertRestoredAssignment(
          client,
          newId(),
          budgetId,
          assignment.month,
          categoryIds[assignment.categoryIndex],
          assignment.budgeted,
        );
      }

      // A backup written before the card-payment keys existed carries no group
      // flag and no account type: this flags the group the restored cards'
      // categories name and gives each card its payment category — the setup
      // account creation writes. Keys present in the payload leave it nothing
      // to do beyond a card the backup had no category for.
      if (scope.plan) await repairCardPayments(client, budgetId, { apply: true });

      // Balances are a cached value maintained by per-write deltas; the bulk
      // inserts above bypass that path, so rebuild them from the restored ledger.
      if (scope.register) await recomputeAccountBalances(client, budgetId);
      // Plan-only: hand surviving register rows to the restored categories.
      if (!scope.register) await relinkCategoryLinks(client, budgetId);

      return {
        groups: scope.plan ? payload.groups.length : 0,
        categories: scope.plan ? payload.categories.length : 0,
        accounts: scope.register ? payload.accounts.length : 0,
        transactions: transactions.length,
        assignments: assignments.length,
        uncategorized,
      };
    });
  }),
];

// Owner-or-member scoping comes from budgetRouter (USER-05); the handler then requires the owner.
export default budgetRouter('/budgets/restore', operations);
