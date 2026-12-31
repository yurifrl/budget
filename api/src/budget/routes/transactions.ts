import type { z } from '@shared/zod';

import { pool, withTransaction } from '../../core/db';
import { implement } from '../../core/operation';
import { HttpError } from '../../core/validate';
import {
  transactionAdd,
  transactionsBulk,
  transactionsBulkPreview,
  transactionsCreate,
  transactionsDelete,
  transactionsGet,
  transactionsList,
  transactionsUpdate,
} from '@shared/contracts/budget';
import { answerCategoryForPayee } from '../domain/categorization';
import { ONE_WAY_ERROR, bothPositive, type createTxnSchema, type subTxnListSchema } from '@shared/contracts/budget/schemas';
import {
  applyBalanceDeltas,
  deriveDeltas,
  type BalanceDelta,
  insertSubTxns,
  resolvePayeeId,
} from '../domain/transactions';
import { transferOverview } from '../domain/transfer-links';
import { importStatement, planStatementImport } from '../domain/statement-import';
import { payeeIdFromRequest } from '../domain/edited-payee';
import { insertMirror, linkExistingSide, removeMirror, resolveTransferPeer } from '../domain/transfers';
import { advanceOccurrence } from '../domain/repeat-schedule';
import { learnCategory } from '../store/payees';
import { updateTransactionInClient } from '../domain/transaction-update';
import { getImportMetadata, listInstallmentSources } from '../../connections';
import { upcomingInstallmentRows } from '../domain/upcoming-installments';
import { budgetRouter } from '../router';
import { findAccountInBudget } from '../store/accounts';
import { categoryInBudget } from '../store/categories';
import { getRepeatRuleSchedule, skipRepeatRulePast } from '../store/repeat-rules';
import * as txnStore from '../store/transactions';
import { listBankRecords } from '../store/bank-fields';
import { withPersonWrite } from '../store/person-write';
import { withImportLock } from '../store/rename-apply';

type CreateTxn = z.output<typeof createTxnSchema>;

/** `YYYY-MM-DD` of a list row's date (pg hands DATE columns over as a Date). */
const dateOf = (d: unknown): string => (d instanceof Date ? d.toISOString() : String(d)).slice(0, 10);

/** Insert one transaction (+ split legs / transfer mirror) and apply balance deltas, atomically. */
async function createTransaction(
  budget_id: string,
  txn: CreateTxn,
  subtransactions: z.output<typeof subTxnListSchema> | undefined,
) {
  return withPersonWrite(pool, async (client) => {
    // Referenced account/category must belong to this budget; otherwise the
    // insert would silently create a cross-budget transaction.
    const acc = await findAccountInBudget(client, txn.account_id, budget_id);
    if (!acc) throw new HttpError(400, 'account not found in budget', 'account_not_in_budget');
    // Closed accounts are immutable — no new transactions (YNAB parity).
    if (acc.closed) throw new HttpError(409, 'account is closed', 'account_closed');
    if (txn.category_id) {
      if (!(await categoryInBudget(client, txn.category_id, budget_id))) throw new HttpError(400, 'category not found in budget', 'category_not_in_budget');
    }
    const payeeId =
      txn.payee_id !== undefined ? await payeeIdFromRequest(client, budget_id, txn.payee_id) : await resolvePayeeId(client, budget_id, txn.payee);
    // A split overrides the single category: the parent carries NULL ("Split")
    // and each leg owns its own category (syscd-app-rlt).
    const isSplit = (subtransactions?.length ?? 0) > 0;
    if (isSplit && txn.category_id) throw new HttpError(400, 'split transactions cannot carry a category_id', 'split_cannot_have_category');
    // A transfer payee makes this row one leg of a transfer (mirror created
    // below); money moving between two on-budget accounts carries no category.
    const peer = await resolveTransferPeer(client, budget_id, payeeId, txn.account_id);
    if (peer && isSplit) throw new HttpError(400, 'a transfer cannot be split', 'transfer_cannot_be_split');
    // Auto-categorization: an explicitly sent category always wins; otherwise
    // the payee's categorization mode decides what, if anything, is preselected.
    const categoryId = isSplit || peer?.internal
      ? null
      : (txn.category_id ?? (txn.inflow > 0 ? null : await answerCategoryForPayee(client, budget_id, payeeId)));
    // Split rows ignore the client amount: the signed parent amount is the
    // sum of legs, computed server-side so the register total can't drift.
    const amount = isSplit
      ? subtransactions!.reduce((sum, s) => sum + s.inflow - s.outflow, 0)
      : txn.inflow - txn.outflow;
    const inserted = await txnStore.insertTransaction(client, {
      budgetId: budget_id,
      accountId: txn.account_id,
      date: txn.date,
      // inflow/outflow and storage are both milliunits.
      amount,
      payeeId,
      categoryId,
      memo: txn.memo || null,
      cleared: txn.cleared,
      approved: txn.approved,
      flag: txn.flag,
      repeat: txn.repeat,
    });
    if (subtransactions && subtransactions.length > 0) {
      await insertSubTxns(client, budget_id, inserted.id, subtransactions);
    }
    // Balance deltas are ALWAYS server-derived (the mirror leg's included);
    // both go through one applyBalanceDeltas.
    let created = inserted;
    let mirrorDeltas: BalanceDelta[] = [];
    if (peer) {
      if (!(await linkExistingSide(client, budget_id, created, peer.accountId, undefined, 0))) mirrorDeltas = (await insertMirror(client, budget_id, created, peer.accountId)).deltas;
      created = await txnStore.getTransaction(client, created.id);
    }
    if (txn.category_id && !peer && !isSplit) await learnCategory(client, budget_id, created.id, txn.category_id);
    // Derived from the row as stored.
    await applyBalanceDeltas(client, budget_id, [
      ...deriveDeltas(null, { account_id: txn.account_id, amount: inserted.amount, cleared: txn.cleared }),
      ...mirrorDeltas,
    ]);
    return created;
  });
}

export const operations = [
  implement(transactionsList, async (_c, { budget_id: budgetId }) => {
    const rows = await txnStore.listLiveTransactions(pool, budgetId);
    // Splits ride along (syscd-app-rlt): one subtransactions query per budget,
    // grouped client-side by transaction_id.
    const subs = await txnStore.listLiveSubtransactions(pool, budgetId);
    const byTxn = new Map<string, unknown[]>();
    for (const row of subs) {
      const list = byTxn.get(row.transaction_id) ?? [];
      list.push(row);
      byTxn.set(row.transaction_id, list);
    }
    // Transfer matcher view (budget-mit6): suggestion icon, pending rule rows, who linked.
    const transfers = await transferOverview(pool, budgetId);
    const stored = rows.map((t) => {
      const s = transfers.rows.get(t.id);
      return {
        ...t,
        subtransactions: byTxn.get(t.id) ?? [],
        transfer_suggestion: s
          ? { confidence: s.confidence, candidate_count: s.candidateCount, counterpart_id: s.counterpartId }
          : null,
        transfer_pending: transfers.pending.get(t.id) ?? null,
        transfer_link_method: t.transfer_transaction_id ? (transfers.methods.get(t.id) ?? null) : null,
      };
    });
    // Card installments the bank has not billed yet: derived per read, never
    // stored (see domain/upcoming-installments), merged newest first.
    const upcoming = upcomingInstallmentRows(await listInstallmentSources(pool, budgetId));
    if (upcoming.length === 0) return stored;
    return [...upcoming.reverse(), ...stored].sort((a, b) => dateOf(b.date).localeCompare(dateOf(a.date)));
  }),

  // Detail read: the row is re-scoped by budget_id in SQL before its import
  // record (keyed by transaction id only) is read.
  implement(transactionsGet, async (_c, { id, budget_id: budgetId }) => {
    const row = await txnStore.getTransactionDetailInBudget(pool, id, budgetId);
    if (!row) throw new HttpError(404, 'transaction not found');
    const [subtransactions, records, meta] = await Promise.all([
      txnStore.listTransactionSubtransactions(pool, id, budgetId),
      listBankRecords(pool, budgetId, [id]),
      getImportMetadata(pool, id),
    ]);
    const { account_connection_id: connectionId, account_institution: bankName, ...transaction } = row;
    return {
      transaction: { ...transaction, subtransactions },
      bank_record: records.get(id),
      import: meta
        ? {
            provider: meta.provider,
            bank_transaction_id: meta.externalTransactionId,
            connection_id: connectionId,
            bank_name: bankName,
            state: meta.blocked ? ('edited' as const) : ('imported' as const),
            last_synced_payload: meta.synced,
            raw: null,
            raw_received_at: meta.receivedAt?.toISOString() ?? null,
            updated_at: meta.updatedAt.toISOString(),
          }
        : null,
    };
  }),

  implement(transactionsCreate, (_c, { budget_id, txn, subtransactions }) =>
    createTransaction(budget_id, txn, subtransactions),
  ),

  // Agent-friendly add: flat input, payee by NAME, one signed amount; the same
  // create path (ownership, payee resolution, auto-category, derived deltas).
  implement(transactionAdd, (_c, input) =>
    createTransaction(
      input.budget_id,
      {
        account_id: input.account_id,
        date: input.date ?? new Date().toISOString().slice(0, 10),
        payee: input.payee,
        category_id: input.category_id ?? null,
        memo: input.memo ?? null,
        outflow: input.amount < 0 ? -input.amount : 0,
        inflow: input.amount > 0 ? input.amount : 0,
        cleared: input.cleared ?? 'uncleared',
        approved: true,
        flag: null,
        repeat: 'never',
      },
      undefined,
    ),
  ),

  implement(transactionsBulkPreview, async (_c, input) =>
    withTransaction(pool, async (client) => {
      await txnStore.beginStatementPreview(client);
      const { rows } = await planStatementImport(client, input);
      return { rows: rows.map(({ decision, payee }) => ({ status: decision.status, payee: payee.name })) };
    }),
  ),

  implement(transactionsBulk, async (_c, input) =>
    withImportLock(pool, input.budget_id, (client) => importStatement(client, input)),
  ),

  implement(transactionsUpdate, async (_c, { id, budget_id, patch, subtransactions }) =>
    withPersonWrite(pool, (client) => updateTransactionInClient(client, { budgetId: budget_id, id, patch, subtransactions, learnCategory: true })),
  ),

  implement(transactionsDelete, async (_c, { id, budget_id: budgetId }) => {
    // Deleting must move the account balances too: the server derives the
    // reversal from the deleted row.
    // Soft-delete scoped to the budget; 404 rather than a silent no-op on a
    // foreign or already-deleted row.
    return withPersonWrite(pool, async (client) => {
      const deleted = await txnStore.softDeleteTransactionInBudget(client, id, budgetId);
      if (!deleted) {
        throw new HttpError(404, 'transaction not found');
      }
      // Deleting a pending upcoming occurrence must not resurrect it: the
      // partial unique index ignores deleted rows, so skip the rule past the
      // occurrence — otherwise the next generation run re-materializes it.
      if (deleted.upcoming && deleted.repeat_rule_id && deleted.occurrence_date) {
        const rule = await getRepeatRuleSchedule(client, deleted.repeat_rule_id);
        if (rule) {
          const after = advanceOccurrence(deleted.occurrence_date, rule.frequency, rule.month_last_day);
          await skipRepeatRulePast(client, deleted.repeat_rule_id, after);
        }
      }
      // Reverse the row's effect — except a pending upcoming
      // occurrence, whose balance delta was withheld and so has nothing to undo.
      // Deleting one side of a transfer takes the other out of the pair: a
      // hand-made mirror is deleted (its reversal is server-derived like every
      // mirror delta); a bank row the matcher linked is restored, never deleted.
      const mirrorDeltas = deleted.transfer_transaction_id
        ? await removeMirror(client, budgetId, id, deleted.transfer_transaction_id)
        : [];
      await applyBalanceDeltas(client, budgetId, [
        ...deriveDeltas(deleted, null),
        ...mirrorDeltas,
      ]);
    });
  }),
];

export default budgetRouter('/transactions', operations);
