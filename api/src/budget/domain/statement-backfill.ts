/**
 * Fill `statement_rows` and `transaction_other_parties` for rows imported before
 * those tables were written, from `transactions.metadata` and the stored
 * statement text. Runs at API boot; it only ever adds missing rows, so running it
 * again changes nothing.
 */

import type { Queryable } from '../../core/db';
import { insertStatementParty, insertStatementRow, listStatementBackfillCandidates, type BackfillCandidate } from '../store/statement-rows';

import { otherPartyOf, statementRowOf } from './statement-row';

export interface BackfillResult {
  /** `statement_rows` written. */
  rows: number;
  /** Other parties written. */
  parties: number;
  /** Transactions that could not be written (logged with their id). */
  failed: number;
}

const BATCH = 500;

async function fill(db: Queryable, t: BackfillCandidate, result: BackfillResult): Promise<void> {
  const row = t.needs_row ? statementRowOf(t.metadata) : null;
  if (row && (await insertStatementRow(db, t.id, t.budget_id, row))) result.rows += 1;
  const party = t.needs_party
    ? otherPartyOf({
        metadata: t.metadata,
        text: t.import_payee_name_original ?? t.import_payee_name,
        amount: Number(t.amount),
        importId: t.import_id,
      })
    : null;
  if (party && (await insertStatementParty(db, t.id, t.budget_id, party))) result.parties += 1;
}

export async function backfillStatementRows(db: Queryable): Promise<BackfillResult> {
  const result: BackfillResult = { rows: 0, parties: 0, failed: 0 };
  let after = '';
  for (;;) {
    const batch = await listStatementBackfillCandidates(db, after, BATCH);
    for (const t of batch) {
      // One bad row must not keep the others out.
      try {
        await fill(db, t, result);
      } catch (err) {
        result.failed += 1;
        console.error(`statement backfill: transaction ${t.id} not written:`, err instanceof Error ? err.message : err);
      }
    }
    if (batch.length < BATCH) return result;
    after = batch[batch.length - 1]!.id;
  }
}
