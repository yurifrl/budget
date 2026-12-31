/** A statement is planned without writes. The import repeats the same plan under the budget's import lock. */
import type { PoolClient } from 'pg';

import type { transactionsBulk } from '@shared/contracts/budget';
import type { z } from '@shared/zod';

import type { Queryable } from '../../core/db';
import { HttpError } from '../../core/validate';
import { findAccountInBudget } from '../store/accounts';
import { saveOtherParty } from '../store/bank-identity-fill';
import { categoryInBudget } from '../store/categories';
import { payeeIdsByName } from '../store/payees';
import { insertStatementRow, undoneOnError } from '../store/statement-rows';
import { findImportRowTexts, insertBulkImportRow, setRowPayee } from '../store/transactions';
import { setTransferHint } from '../store/transfers';
import { applyPayeeCategoryAnswer } from './categorization';
import { statementBase, statementDecisions, type StatementTxn } from './statement-duplicates';
import { otherPartyOf, statementBankFields, statementRowOf } from './statement-row';
import {
  applyBalanceDeltas,
  loadRenameRules,
  matchingRule,
  planImportedPayee,
  upsertPayee,
  type ImportedPayeePlan,
} from './transactions';
import { linkTransfers } from './transfer-links';
import { ensureTransferPayee, statementTransferPayee } from './transfer-payees';

type Batch = z.output<typeof transactionsBulk.input>;

function partyInputOf(txn: StatementTxn, importId = txn.import_id ?? 'YNAB:') {
  return { metadata: txn.metadata, text: txn.import_payee_name_original ?? txn.payee, amount: txn.inflow - txn.outflow, importId };
}

async function statementPayees(db: Queryable, budgetId: string, txns: StatementTxn[]) {
  const rules = await loadRenameRules(db, budgetId);
  const byText = new Map<string, ImportedPayeePlan>();
  const transfers = new Map<string, Awaited<ReturnType<typeof statementTransferPayee>>>();
  const payees: ImportedPayeePlan[] = [];
  const names = new Set<string>();
  for (const txn of txns) {
    const name = txn.payee.trim();
    // A payee chosen in the review overrides bank rules. Two rows of the same
    // text can otherwise have different winners under a bank field rule.
    const chosen = txn.import_payee_name_original !== undefined && txn.import_payee_name_original.trim() !== name;
    const facts = { bank_fields: statementBankFields(partyInputOf(txn)) };
    const rule = chosen ? 'chosen' : matchingRule(rules, name, facts)?.id ?? '';
    const key = `${rule}\0${name}`;
    let plan = byText.get(key);
    if (!plan) {
      plan = await planImportedPayee(db, budgetId, name, rules, { chosen, facts });
      if (plan.transferAccountId) {
        const transfer = transfers.get(plan.transferAccountId) ?? await statementTransferPayee(db, budgetId, plan.transferAccountId);
        transfers.set(plan.transferAccountId, transfer);
        if (transfer.reservedName === plan.ordinaryName) plan = { ...plan, name: '', ordinaryName: null };
      }
      byText.set(key, plan);
      if (plan.ordinaryName && !plan.assignedPayeeId) names.add(plan.ordinaryName);
    }
    payees.push(plan);
  }
  const ids = await payeeIdsByName(db, budgetId, [...names]);
  return { payees, ids, transfers };
}

export async function planStatementImport(db: Queryable, { budget_id, account_id, txns }: Batch) {
  const account = await findAccountInBudget(db, account_id, budget_id);
  if (!account) throw new HttpError(400, 'account not found in budget', 'account_not_in_budget');
  if (account.closed) throw new HttpError(409, 'account is closed', 'account_closed');
  for (const id of new Set(txns.map((txn) => txn.category_id))) {
    if (id && !(await categoryInBudget(db, id, budget_id))) {
      throw new HttpError(400, 'category not found in budget', 'category_not_in_budget');
    }
  }

  const { payees, ids, transfers } = await statementPayees(db, budget_id, txns);
  const bankIds = new Set<string>();
  const bases = new Set<string>();
  for (const txn of txns) {
    if (txn.import_id) bankIds.add(txn.import_id);
    else bases.add(statementBase(txn));
  }
  const decide = statementDecisions(await findImportRowTexts(db, budget_id, account_id, [...bankIds], [...bases]));
  const rows = txns.map((txn, i) => {
    const payee = payees[i]!;
    const { transferAccountId, ordinaryName, assignedPayeeId } = payee;
    // New payees have no database id yet. Group their occurrences by name
    // (or transfer account) until the write supplies the actual id.
    const key = transferAccountId
      ? transfers.get(transferAccountId)?.key ?? `account:${transferAccountId}`
      : assignedPayeeId ?? (ordinaryName ? ids.get(ordinaryName) ?? `new:${ordinaryName}` : '-');
    return { txn, payee, decision: decide(txn, key) };
  });
  return { rows, ids, transfers };
}

async function storeStatementDetails(client: PoolClient, budgetId: string, id: string, txn: StatementTxn, importId: string) {
  // Nothing else keeps the file line. Save it atomically with the transaction.
  const row = statementRowOf(txn.metadata, txn.original_line);
  if (row) {
    await insertStatementRow(client, id, budgetId, row).catch((err: unknown) => {
      console.error(`import: line ${row.line_number ?? '?'} of the file not stored, nothing imported:`, err);
      throw new HttpError(500, 'a row of the file could not be saved, nothing was imported', 'import_not_saved');
    });
  }
  const lost = await undoneOnError(client, async () => {
    const party = otherPartyOf(partyInputOf(txn, importId));
    if (party) await saveOtherParty(client, budgetId, id, party);
  });
  if (lost) console.warn(`import: other party of transaction ${id} not written: ${lost.message}`);
}

/** Called inside withImportLock. The unique index remains the last check against a concurrent insert. */
export async function importStatement(client: PoolClient, batch: Batch) {
  const { budget_id: budgetId, account_id: accountId } = batch;
  const { rows, ids, transfers } = await planStatementImport(client, batch);
  const transferKeys = new Map<string, string>();
  const insertedIds: string[] = [];
  let unclearedDelta = 0;
  for (const { txn, payee, decision } of rows) {
    if (decision.status !== 'new') continue;
    const { ordinaryName, transferAccountId: hint } = payee;
    if (hint && !transferKeys.has(hint)) {
      const ensured = await ensureTransferPayee(client, budgetId, hint);
      transferKeys.set(hint, transfers.get(hint)?.key ?? ensured);
    }
    let payeeId = payee.assignedPayeeId ?? (ordinaryName ? ids.get(ordinaryName) : null);
    const createPayee = async () => {
      if (!ordinaryName) return null;
      const id = await upsertPayee(client, budgetId, ordinaryName);
      if (id) ids.set(ordinaryName, id);
      return id;
    };
    // Only a generated key needs a new ordinary payee before the insert.
    // With a bank id defer creation until the unique index accepted the row.
    let importId = txn.import_id;
    if (!importId) {
      if (!hint && payeeId === undefined) payeeId = await createPayee();
      const key = hint ? transferKeys.get(hint) : payeeId;
      importId = `${statementBase(txn)}:${key ?? '-'}:${decision.occurrence}`;
    }
    const amount = txn.inflow - txn.outflow;
    const inserted = await insertBulkImportRow(client, {
      budgetId, accountId, date: txn.date, amount, payeeId: payeeId ?? null, categoryId: txn.category_id,
      memo: txn.memo || null, importId,
      importPayeeName: txn.import_payee_name ?? txn.payee,
      importPayeeNameOriginal: txn.import_payee_name_original ?? txn.payee,
    });
    if (!inserted) continue;
    if (payeeId === undefined) await setRowPayee(client, inserted, await createPayee());
    if (hint && hint !== accountId && !txn.category_id) await setTransferHint(client, budgetId, inserted, hint);
    await storeStatementDetails(client, budgetId, inserted, txn, importId);
    insertedIds.push(inserted);
    unclearedDelta += amount;
  }
  if (insertedIds.length) {
    await linkTransfers(client, budgetId);
    await applyPayeeCategoryAnswer(client, budgetId, insertedIds);
    // Balance moves take the account lock last.
    await applyBalanceDeltas(client, budgetId, [{ account_id: accountId, cleared_delta: 0, uncleared_delta: unclearedDelta }]);
  }
  return { imported: insertedIds.length, duplicates: rows.length - insertedIds.length };
}
