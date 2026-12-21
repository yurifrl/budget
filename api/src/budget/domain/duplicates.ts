/**
 * Potential duplicates (budget-slqx): a reconciliation transfer created at a
 * person's request and a real imported row in the same account that looks like
 * the same money.
 */
import type { Queryable } from '../../core/db';
import * as store from '../store/duplicates';
import { listBankTexts } from '../store/rename-apply';
import { daysApart, MAX_TRANSFER_DAYS_APART } from './transfer-matcher';

export interface DuplicateSideView {
  transaction_id: string;
  date: string;
  amount: number;
  payee_id: string | null;
  payee_name: string | null;
  bank_text: string | null;
}

export interface DuplicatePairView {
  reconciliation: DuplicateSideView;
  bank: DuplicateSideView;
  days_apart: number;
  other_account_id: string | null;
  other_account_name: string | null;
}

/** The list the Potential duplicates tab shows. */
export async function listDuplicates(db: Queryable, budgetId: string): Promise<DuplicatePairView[]> {
  const rows = await store.listDuplicatePairs(db, budgetId, MAX_TRANSFER_DAYS_APART);
  if (rows.length === 0) return [];
  const ids = [...new Set(rows.flatMap((r) => [r.reconciliation_id, r.bank_id]))];
  const texts = await listBankTexts(db, budgetId, ids);
  return rows.map((r) => ({
    reconciliation: {
      transaction_id: r.reconciliation_id,
      date: r.reconciliation_date,
      amount: Number(r.reconciliation_amount),
      payee_id: r.reconciliation_payee_id,
      payee_name: r.reconciliation_payee_name,
      bank_text: texts.get(r.reconciliation_id) ?? null,
    },
    bank: {
      transaction_id: r.bank_id,
      date: r.bank_date,
      amount: Number(r.bank_amount),
      payee_id: r.bank_payee_id,
      payee_name: r.bank_payee_name,
      bank_text: texts.get(r.bank_id) ?? null,
    },
    days_apart: daysApart(r.reconciliation_date, r.bank_date),
    other_account_id: r.other_account_id,
    other_account_name: r.other_account_name,
  }));
}
