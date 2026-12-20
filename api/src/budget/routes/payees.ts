import { pool, withTransaction, type Queryable } from '../../core/db';
import { implement } from '../../core/operation';
import { HttpError } from '../../core/validate';
import {
  payeesCreate,
  payeesDelete,
  payeesList,
  payeesMerge,
  payeesRename,
  payeesRenameRulesAdd,
  payeesRenameRulesApply,
  payeesRenameRulesApplyPreview,
  payeesRenameRulesList,
  payeesRenameRulesRemove,
  payeesRenameRulesRevert,
  payeesRenameRulesUpdate,
  payeesSetAnswer,
  payeesSetHidden,
  payeesSetRenameRule,
  payeesTransactions,
} from '@shared/contracts/budget';
import { setPayeeAnswer } from '../domain/payee-answer';
import { planRuleApply, revertRuleApply, writeRuleApply } from '../domain/rename-apply';
import { addRenameRule, assertRuleAllowed, ruleWrite } from '../domain/rename-rules';
import { lockBudgetImportWrites, withApplyLockTimeout } from '../store/rename-apply';
import { assertNotTransferPayee, transferPayeeProtected } from '../domain/transfer-payees';
import { budgetRouter } from '../router';
import type { IdentityUser } from '../../user';
import * as payeesStore from '../store/payees';
import * as rulesStore from '../store/rename-rules';
import type { PayeeNameHolder } from '../store/payees';

const PAYEE_NAME_UNIQUE = 'payees_budget_id_name_key';

/** 409 naming the payee that already holds the name. Merge is only offered when it can work. */
function payeeNameConflict(other: PayeeNameHolder): HttpError {
  if (other.transfer) {
    return new HttpError(409, `The name "${other.name}" is reserved for a transfer payee. Choose a different name.`, 'payee_name_reserved', { name: other.name });
  }
  if (other.deleted) {
    return new HttpError(409, `A deleted payee is already named "${other.name}". Choose a different name.`, 'payee_name_deleted_exists', { name: other.name });
  }
  return new HttpError(
    409,
    `A payee named "${other.name}" already exists. Choose a different name, or use Merge to combine them.`,
    'payee_name_exists',
    { name: other.name },
  );
}

async function requirePayee(budgetId: string, id: string): Promise<void> {
  if (!(await payeesStore.livePayeeExists(pool, budgetId, id))) throw new HttpError(404, 'payee not found');
}

async function requirePayeeIn(db: Queryable, budgetId: string, id: string): Promise<void> {
  if (!(await payeesStore.livePayeeExists(db, budgetId, id))) throw new HttpError(404, 'payee not found');
}

/** An apply or revert that could not get the budget's import lock (or a row) in time: 409, the person can simply try again. */
const syncRunning = () => new HttpError(409, 'A bank sync is running for this budget. Try again in a moment.', 'bank_sync_running');

export const operations = [
  // Transfer payees (one per account) are listed only on request: the pickers
  // and Manage Payees show them through the accounts, not as ordinary payees.
  implement(payeesList, async (_c, { budget_id, hidden, include_transfers }) => {
    // A rule only the old columns hold (written by the other app) is part of what the list returns, computed at read time.
    return payeesStore.listPayees(pool, budget_id, hidden, include_transfers === 'true');
  }),

  // Creating a payee by name is not an import: no renaming rule applies, the payee is created (or found) by the name given.
  implement(payeesCreate, async (_c, { budget_id, name, hidden }) =>
    payeesStore.insertPayee(pool, { budgetId: budget_id, name, hidden: hidden ?? false }),
  ),

  // GET /:id/transactions?budget_id=… — paginated ledger for one payee.
  implement(payeesTransactions, async (_c, { id, budget_id, limit, offset }) => {
    await requirePayee(budget_id, id);
    return payeesStore.payeeTransactionsPage(pool, id, budget_id, limit, offset);
  }),

  implement(payeesRename, async (_c, { id, budget_id, name }) => {
    await requirePayee(budget_id, id);
    await assertNotTransferPayee(pool, budget_id, id);
    // Case-insensitive pre-check for a friendly message (the DB constraint is
    // case-sensitive, so it can't catch "ifood" vs "iFood"). The payee itself is
    // excluded so a case-only rename of the same payee ("ifood" -> "iFood") works.
    const clash = await payeesStore.findPayeeNameClash(pool, budget_id, id, name);
    if (clash) throw payeeNameConflict(clash);
    // The payee must belong to this budget and not be tombstoned; otherwise the
    // update would silently rename another budget's row.
    let renamed: boolean;
    try {
      renamed = await payeesStore.renamePayee(pool, id, budget_id, name);
    } catch (err) {
      // A concurrent request can win the race between the check above and this
      // UPDATE: the unique constraint is the source of truth, so map it to 409.
      const pgErr = err as { code?: string; constraint?: string };
      if (pgErr.code === '23505' && pgErr.constraint === PAYEE_NAME_UNIQUE) {
        const taken = await payeesStore.findPayeeByExactName(pool, budget_id, name);
        throw payeeNameConflict(taken ?? { name, deleted: false, transfer: false });
      }
      throw err;
    }
    if (!renamed) throw new HttpError(404, 'payee not found');
  }),

  // The payee's standing answer (budget-oe8f): re-open, write and fill in one transaction.
  implement(payeesSetAnswer, async (_c, { id, budget_id, answer }) =>
    withTransaction(pool, (client) => setPayeeAnswer(client, budget_id, id, answer)),
  ),

  implement(payeesSetHidden, async (_c, { id, budget_id, hidden }) => {
    if (hidden) await assertNotTransferPayee(pool, budget_id, id);
    if (!(await payeesStore.setPayeeHidden(pool, id, budget_id, hidden))) throw new HttpError(404, 'payee not found');
  }),

  // Soft-delete only: transactions keep their payee_id, so a hard delete would
  // orphan them — the UI offers merge instead.
  implement(payeesDelete, async (_c, { id, budget_id }) => {
    await assertNotTransferPayee(pool, budget_id, id);
    await withTransaction(pool, async (client) => {
      if (!(await payeesStore.softDeletePayee(client, id, budget_id))) throw new HttpError(404, 'payee not found');
      // A deleted payee takes no imported text any more: its rules go with it.
      await rulesStore.deletePayeeRules(client, budget_id, id);
      await rulesStore.syncLegacyRuleColumns(client, budget_id, id);
    });
  }),

  /**
   * Merge: every transaction of the source payee re-points to the target
   * (same budget, live), then the source is soft-deleted — matching the issue
   * spec ("source payee txns re-pointed to target, source soft-deleted").
   */
  implement(payeesMerge, async (_c, { id, budget_id, target_id }) => {
    if (target_id === id) throw new HttpError(400, 'cannot merge a payee into itself', 'cannot_merge_into_itself');

    return withTransaction(pool, async (client) => {
      const rows = await payeesStore.lockLivePayees(client, [id, target_id], budget_id);
      if (!rows.some((r) => r.id === id)) throw new HttpError(404, 'payee not found');
      if (!rows.some((r) => r.id === target_id)) throw new HttpError(404, 'target payee not found');
      // A transfer payee belongs to its account: neither the source nor the target of a merge.
      for (const merging of [id, target_id]) {
        const row = rows.find((r) => r.id === merging);
        if (row?.transfer_account_id) throw transferPayeeProtected(row.name);
      }

      // A rule only the old columns hold is adopted before the source is deleted, so it moves with the rest.
      await rulesStore.adoptColumnRule(client, budget_id, id);
      await rulesStore.adoptColumnRule(client, budget_id, target_id);
      const merged = await payeesStore.movePayeeTransactions(client, id, target_id);
      await payeesStore.markPayeeDeleted(client, id);
      // The merged payee's renaming rules now assign the target (imported text that used to
      // become the merged payee keeps resolving to the same rows' payee).
      await rulesStore.moveRules(client, budget_id, id, target_id);
      await rulesStore.syncLegacyRuleColumns(client, budget_id, id);
      await rulesStore.syncLegacyRuleColumns(client, budget_id, target_id);
      return { merged_transactions: merged, source_deleted: true };
    });
  }),

  // The single-rule form the released clients use: the payee's FIRST "is" / "contains" rule.
  // Other rules of the payee (and "starts with" / "ends with" rules) are never touched.
  implement(payeesSetRenameRule, async (_c, { id, budget_id, match_type, condition }) =>
    withTransaction(pool, async (client) => {
      await requirePayeeIn(client, budget_id, id);
      await rulesStore.adoptColumnRule(client, budget_id, id);
      const first = (await rulesStore.listPayeeRules(client, budget_id, id)).find((r) => r.match_type === 'is' || r.match_type === 'contains');
      if (condition === '') {
        if (first) await rulesStore.deleteRule(client, budget_id, id, first.id);
      } else {
        await assertRuleAllowed(client, budget_id, match_type, condition, first ?? null, { enforceMinLength: false });
        await ruleWrite(client, budget_id, match_type, condition, () =>
          first ? rulesStore.updateRule(client, budget_id, id, first.id, match_type, condition) : rulesStore.insertRule(client, budget_id, id, match_type, condition),
        );
      }
      await rulesStore.syncLegacyRuleColumns(client, budget_id, id);
    }),
  ),

  // Renaming rules of a payee, any number: "imported text that <is | contains | starts with |
  // ends with> X is renamed to this payee".
  implement(payeesRenameRulesList, async (_c, { id, budget_id }) => {
    await requirePayee(budget_id, id);
    return rulesStore.listPayeeRules(pool, budget_id, id);
  }),

  implement(payeesRenameRulesAdd, async (_c, { id, budget_id, match_type, condition }) =>
    withTransaction(pool, async (client) => {
      await requirePayeeIn(client, budget_id, id);
      return addRenameRule(client, budget_id, id, match_type, condition);
    }),
  ),

  implement(payeesRenameRulesUpdate, async (_c, { id, budget_id, rule_id, match_type, condition }) =>
    withTransaction(pool, async (client) => {
      await requirePayeeIn(client, budget_id, id);
      await rulesStore.adoptColumnRule(client, budget_id, id);
      const existing = await rulesStore.getRule(client, budget_id, id, rule_id);
      if (!existing) throw new HttpError(404, 'rule not found');
      await assertRuleAllowed(client, budget_id, match_type, condition, existing);
      const rule = await ruleWrite(client, budget_id, match_type, condition, () => rulesStore.updateRule(client, budget_id, id, rule_id, match_type, condition));
      await rulesStore.syncLegacyRuleColumns(client, budget_id, id);
      return rule!;
    }),
  ),

  implement(payeesRenameRulesRemove, async (_c, { id, budget_id, rule_id }) =>
    withTransaction(pool, async (client) => {
      await requirePayeeIn(client, budget_id, id);
      await rulesStore.adoptColumnRule(client, budget_id, id);
      if (!(await rulesStore.deleteRule(client, budget_id, id, rule_id))) throw new HttpError(404, 'rule not found');
      await rulesStore.syncLegacyRuleColumns(client, budget_id, id);
    }),
  ),

  // Applying ONE rule to past transactions, on purpose (budget-ou8p): preview, apply, revert.
  implement(payeesRenameRulesApplyPreview, async (_c, { id, budget_id, rule_id }) => {
    await requirePayee(budget_id, id);
    if (!(await rulesStore.getRule(pool, budget_id, id, rule_id))) throw new HttpError(404, 'rule not found');
    const plan = await planRuleApply(pool, budget_id, rule_id);
    return {
      rule_id,
      count: plan.changes.length,
      sample: plan.changes.slice(0, 10).map(({ row }) => ({
        id: row.id,
        account_id: row.account_id,
        date: row.date,
        amount: Number(row.amount),
        payee_id: row.payee_id,
        payee_name: row.payee_name,
        bank_text: row.bank_text,
      })),
      skipped: plan.skipped,
    };
  }),

  implement(payeesRenameRulesApply, async (c, { id, budget_id, rule_id }) =>
    withTransaction(pool, async (client) => {
      await requirePayeeIn(client, budget_id, id);
      if (!(await rulesStore.getRule(client, budget_id, id, rule_id))) throw new HttpError(404, 'rule not found');
      // The same per-budget lock the bank sync takes for its writes: no deadlock with a running sync.
      return withApplyLockTimeout(client, async () => {
        await lockBudgetImportWrites(client, [budget_id], 'exclusive');
        const plan = await planRuleApply(client, budget_id, rule_id, true);
        const user: IdentityUser | undefined = c.get('user');
        const { applyId, rows } = await writeRuleApply(client, budget_id, plan, user?.id ?? null);
        return { apply_id: applyId, rule_id, changed: rows.length, rows, skipped: plan.skipped };
      }, syncRunning);
    }),
  ),

  implement(payeesRenameRulesRevert, async (_c, { budget_id, apply_id }) =>
    withTransaction(pool, (client) => withApplyLockTimeout(client, () => revertRuleApply(client, budget_id, apply_id), syncRunning)),
  ),
];

export default budgetRouter('/payees', operations);
