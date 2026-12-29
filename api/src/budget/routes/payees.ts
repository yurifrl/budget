import {enqueueJob} from '../../jobs';
import { pool, withTransaction, type Queryable } from '../../core/db';
import { implement } from '../../core/operation';
import { HttpError } from '../../core/validate';
import {
  payeesCreate,
  payeesDelete,
  payeesFieldRuleMatches,
  payeesList,
  payeesMerge,
  payeesMergeHistory,
  payeesMergeMany,
  payeesMergeUndo,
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
  payeesUnconvertedRules,
} from '@shared/contracts/budget';
import { fieldRuleText, parseFieldRule } from '@shared/domain/field-rule';
import { setPayeeAnswer } from '../domain/payee-answer';
import { mergePayees, payeeNameConflict } from '../domain/payee-merge';
import { undoDirectoryConsolidation } from '../store/payee-group-steps';
import { planRuleApply, revertRuleApply, tryFieldRule, writeRuleApply } from '../domain/rename-apply';
import { addRenameRule, assertNamesOneAccount, assertRuleAllowed, ruleToStore, ruleWrite } from '../domain/rename-rules';
import { lockBudgetImportWrites, syncRunning, withApplyLockTimeout } from '../store/rename-apply';
import { assertNotTransferPayee } from '../domain/transfer-payees';
import { budgetRouter } from '../router';
import type { IdentityUser } from '../../user';
import { listImportedBankFields } from '../store/bank-fields';
import { listUnconvertedRules } from '../store/rule-conversion';
import * as payeesStore from '../store/payees';
import * as payeeMergeStore from '../store/payee-merge';
import * as rulesStore from '../store/rename-rules';
import { payeeRulesToWire, ruleToWire } from '../domain/rule-wire';

const PAYEE_NAME_UNIQUE = 'payees_budget_id_name_key';

async function requirePayee(budgetId: string, id: string): Promise<void> {
  if (!(await payeesStore.livePayeeExists(pool, budgetId, id))) throw new HttpError(404, 'payee not found');
}

async function requirePayeeIn(db: Queryable, budgetId: string, id: string): Promise<void> {
  if (!(await payeesStore.livePayeeExists(db, budgetId, id))) throw new HttpError(404, 'payee not found');
}

export const operations = [
  // Transfer payees (one per account) are listed only on request: the pickers
  // and Manage Payees show them through the accounts, not as ordinary payees.
  implement(payeesList, async (_c, { budget_id, hidden, include_transfers }) => {
    // A rule only the old columns hold (written by the other app) is part of what the list returns, computed at read time.
    const payees = await payeesStore.listPayees(pool, budget_id, hidden, include_transfers === 'true');
    return payees.map((payee) => ({ ...payee, rename_rules: payee.rename_rules.map(ruleToWire) }));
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

  // The payee's standing answer (budget-oe8f): re-open, write and fill in one transaction, under the budget's import
  // lock; a running sync that holds it past the lock timeout is a 409 the person can retry.
  implement(payeesSetAnswer, async (_c, { id, budget_id, answer }) =>
    withTransaction(pool, (client) => withApplyLockTimeout(client, () => setPayeeAnswer(client, budget_id, id, answer), syncRunning)),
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
    });
  }),

  /**
   * Single-payee merge kept for the released clients: runs the same merge
   * implementation as budget_payees_merge_many (one source -> target).
   */
  implement(payeesMerge, async (_c, { id, budget_id, target_id }) => {
    if (target_id === id) throw new HttpError(400, 'cannot consolidate a payee with itself', 'cannot_merge_into_itself');
    return withTransaction(pool, (client) =>
      withApplyLockTimeout(client, async () => {
        await lockBudgetImportWrites(client, [budget_id], 'exclusive');
        const merged = await mergePayees(client, budget_id, { sourceIds: [id], targetId: target_id });
        return { merged_transactions: merged.merged_transactions, source_deleted: true };
      }, syncRunning),
    );
  }),

  // Merge one or several payees into a kept one, snapshotting enough to undo it.
  implement(payeesMergeMany, async (_c, { budget_id, source_ids, target_id, name }) =>
    withTransaction(pool, (client) =>
      withApplyLockTimeout(client, async () => {
        await lockBudgetImportWrites(client, [budget_id], 'exclusive');
        return mergePayees(client, budget_id, { sourceIds: source_ids, targetId: target_id, name });
      }, syncRunning),
    ),
  ),

  // Take a merge back: only what still holds what the merge did is restored.
  implement(payeesMergeUndo, async (_c, { budget_id, merge_id }) =>
    withTransaction(pool, (client) =>
      withApplyLockTimeout(client, async () => {
        await lockBudgetImportWrites(client, [budget_id], 'exclusive');
        return undoDirectoryConsolidation(client, budget_id, merge_id);
      }, syncRunning),
    ),
  ),

  implement(payeesMergeHistory, async (_c, { budget_id }) => ({ merges: await payeeMergeStore.mergeHistory(pool, budget_id) })),

  // The single-rule form the released clients use: the payee's FIRST "is" / "contains" rule.
  // Other rules of the payee (and "starts with" / "ends with" rules) are never touched.
  implement(payeesSetRenameRule, async (_c, { id, budget_id, match_type, condition }) =>
    withTransaction(pool, async (client) => {
      await requirePayeeIn(client, budget_id, id);
      const first = (await rulesStore.listPayeeRules(client, budget_id, id)).find((r) => r.match_type === 'is' || r.match_type === 'contains');
      if (condition === '') {
        if (first) await rulesStore.deleteRule(client, budget_id, id, first.id);
      } else {
        await assertRuleAllowed(client, budget_id, match_type, condition, first ?? null, { enforceMinLength: false });
        await ruleWrite(client, budget_id, match_type, condition, () =>
          first ? rulesStore.updateRule(client, budget_id, id, first.id, match_type, condition) : rulesStore.insertRule(client, budget_id, id, match_type, condition),
        );
      }
    }),
  ),

  // Renaming rules of a payee, any number: "imported text that <is | contains | starts with |
  // ends with> X is renamed to this payee".
  implement(payeesRenameRulesList, async (_c, { id, budget_id }) => {
    await requirePayee(budget_id, id);
    return payeeRulesToWire(pool, budget_id, id, await rulesStore.listPayeeRules(pool, budget_id, id));
  }),

  implement(payeesRenameRulesAdd, async (_c, { id, budget_id, match_type, condition, weight }) =>
    withTransaction(pool, async (client) => {
      await requirePayeeIn(client, budget_id, id);
      const rule = await addRenameRule(client, budget_id, id, match_type, condition, weight);
      return (await payeeRulesToWire(client, budget_id, id, [rule]))[0]!;
    }),
  ),

  implement(payeesRenameRulesUpdate, async (_c, { id, budget_id, rule_id, match_type: type, condition: text, weight }) =>
    withTransaction(pool, async (client) => {
      await requirePayeeIn(client, budget_id, id);
      const existing = await rulesStore.getRule(client, budget_id, id, rule_id);
      if (!existing) throw new HttpError(404, 'rule not found');
      // An old expression that was not converted may keep its text (a new weight), as a rule that is not changed. An old app sends a
      // field rule back as the expression it was shown.
      const [shown] = existing.match_type === 'field' && type === 'metadata' ? await payeeRulesToWire(client, budget_id, id, [existing]) : [];
      const kept = (existing.match_type === type && existing.condition === text) || shown?.condition === text;
      const written = kept ? existing : await ruleToStore(client, budget_id, type, text, existing);
      const { match_type, condition } = written;
      await assertRuleAllowed(client, budget_id, match_type, condition, existing);
      await assertNamesOneAccount(client, budget_id, id, match_type, condition, existing);
      const rule = await ruleWrite(client, budget_id, match_type, condition, () => rulesStore.updateRule(client, budget_id, id, rule_id, match_type, condition, weight));
      if(weight!==undefined && weight!==(existing.weight??0)){
        await enqueueJob(client,{jobType:'payee_rule_replay',subjectKey:budget_id+':'+rule_id+':'+crypto.randomUUID(),input:{budgetId:budget_id,ruleId:rule_id}});
      }
      // The expression a rule is judged by follows an edit of it, also one that says the same fields. It stays when only the fields
      // were sent, unchanged.
      const alias = (type === 'field' && condition === existing.condition ? existing.alias : written.alias) ?? null;
      if (match_type === 'field' && alias !== existing.alias) {
        if (alias) await rulesStore.saveRuleAlias(client, budget_id, rule_id, alias, condition);
        else await rulesStore.deleteRuleAlias(client, budget_id, rule_id);
      }
      return (await payeeRulesToWire(client, budget_id, id, [{ ...rule!, alias }]))[0]!;
    }),
  ),

  implement(payeesRenameRulesRemove, async (_c, { id, budget_id, rule_id }) =>
    withTransaction(pool, async (client) => {
      await requirePayeeIn(client, budget_id, id);
      const rule = await rulesStore.getRule(client, budget_id, id, rule_id);
      if (!rule) throw new HttpError(404, 'rule not found');
      // An undo puts a rule back by the expression it was listed as: an old rule as it was, a field rule from its alias.
      const [listed] = await payeeRulesToWire(client, budget_id, id, [rule]);
      if (listed!.field_condition) await rulesStore.saveRuleAlias(client, budget_id, rule_id, listed!.condition, listed!.field_condition, !rule.alias);
      if (rule.match_type === 'metadata') await rulesStore.keepRemovedExpression(client, budget_id, rule_id, rule.condition);
      await rulesStore.deleteRule(client, budget_id, id, rule_id);
    }),
  ),

  // Trying a field rule that is not saved yet.
  implement(payeesFieldRuleMatches, async (_c, { budget_id, condition, weight, payee_id, rule_id }) => {
    const parsed = parseFieldRule(condition);
    if (!parsed.ok) throw new HttpError(400, 'not a field rule');
    const { rows, takes } = await tryFieldRule(pool, budget_id, { condition: fieldRuleText(parsed.conditions), weight, payeeId: payee_id, ruleId: rule_id });
    return { count: rows.length, sample: rows.slice(0, 10).map(({ own_side: _own, account_id: _account, ...row }) => row), takes };
  }),

  implement(payeesUnconvertedRules, async (_c, { budget_id }) => listUnconvertedRules(pool, budget_id)),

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
