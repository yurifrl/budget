/**
 * Fill `statement_rows` and `transaction_other_parties` for rows imported before
 * those tables were written, from `transactions.metadata` and the stored
 * statement text. A file row is written once, and once more where it lacks the
 * file's own words for the other party; its other party is read again each
 * run, so a better reading replaces or removes what an earlier one stored. Runs
 * at worker start; a run that reads the same as the last writes nothing.
 */

import type { Pool } from 'pg';

import { withTransaction, type Queryable } from '../../core/db';
import { deleteOtherParty, saveOtherParty } from '../store/bank-identity-fill';
import { lockBudgetImportWrites } from '../store/rename-apply';
import {
  insertStatementRow,
  listStatementBackfillBudgets,
  listStatementBackfillCandidates,
  undoneOnError,
  type BackfillCandidate,
} from '../store/statement-rows';

import { otherPartyOf, statementRowOf } from './statement-row';

export interface BackfillResult {
  /** `statement_rows` added or completed. */
  rows: number;
  /** Other parties added or changed. */
  parties: number;
  /** Other parties an earlier reading stored that the row does not name. */
  removed: number;
  /** Transactions that could not be written (logged with their id). */
  failed: number;
}

/** Rows per hold of the import lock: short, because a person renaming an account or importing a file waits 5 s for it. */
const BATCH = 100;

const nothing = (): BackfillResult => ({ rows: 0, parties: 0, removed: 0, failed: 0 });

async function fill(db: Queryable, t: BackfillCandidate): Promise<BackfillResult> {
  const done = nothing();
  const row = t.needs_row ? statementRowOf(t.metadata) : null;
  if (row && (await insertStatementRow(db, t.id, t.budget_id, row))) done.rows = 1;
  if (!t.reads_party) return done;
  // The amount may have been edited since the import: where the text does not say the side, the stored one stands.
  const amount = t.party_direction === null ? Number(t.amount) : t.party_direction === 'payer' ? 1 : -1;
  const party = otherPartyOf({ metadata: t.metadata, text: t.import_payee_name_original ?? t.import_payee_name, amount, importId: t.import_id });
  if (party) {
    if (await saveOtherParty(db, t.budget_id, t.id, party)) done.parties = 1;
  } else if (t.party_direction !== null && (await deleteOtherParty(db, t.budget_id, t.id))) {
    done.removed = 1;
  }
  return done;
}

export async function backfillStatementRows(db: Pool): Promise<BackfillResult> {
  const result = nothing();
  for (const budgetId of await listStatementBackfillBudgets(db)) {
    let after = '';
    for (;;) {
      // One commit per batch, so clients see the budget change once; the lock keeps a bank sync from
      // linking a row between reading it and writing what the file says.
      const page = await withTransaction(db, async (client) => {
        await lockBudgetImportWrites(client, [budgetId], 'exclusive');
        const batch = await listStatementBackfillCandidates(client, budgetId, after, BATCH);
        const counts = nothing();
        for (const t of batch) {
          // One bad row must not keep the others out.
          const failure = await undoneOnError(client, async () => {
            const done = await fill(client, t);
            counts.rows += done.rows;
            counts.parties += done.parties;
            counts.removed += done.removed;
          });
          if (failure) {
            counts.failed += 1;
            console.error(`statement backfill: transaction ${t.id} not written: ${failure.message}`);
          }
        }
        return { counts, size: batch.length, last: batch.at(-1)?.id };
      });
      result.rows += page.counts.rows;
      result.parties += page.counts.parties;
      result.removed += page.counts.removed;
      result.failed += page.counts.failed;
      if (page.last === undefined || page.size < BATCH) break;
      after = page.last;
    }
  }
  return result;
}
