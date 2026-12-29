/**
 * SQL of the imported-file tables: `statement_rows` and the file's side of
 * `transaction_other_parties`. Both inserts keep what is already there, so an
 * import or a backfill run again writes nothing (and bumps no budget revision).
 */

import type { OtherParty } from '@shared/domain/bank-identity';

import type { Queryable } from '../../core/db';
import type { StatementRow } from '../domain/statement-row';

/** True when the row was written. */
export async function insertStatementRow(db: Queryable, transactionId: string, budgetId: string, row: StatementRow): Promise<boolean> {
  const result = await db.query(
    `INSERT INTO public.statement_rows
       (transaction_id, budget_id, source, line_number, original_line, description, external_id, card, entry_type)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (transaction_id) DO NOTHING`,
    [transactionId, budgetId, row.source, row.line_number, row.original_line, row.description, row.external_id, row.card, row.entry_type],
  );
  return result.rowCount === 1;
}

/** The other party a file names; a row the bank already described is left as it is. True when written. */
export async function insertStatementParty(db: Queryable, transactionId: string, budgetId: string, party: OtherParty): Promise<boolean> {
  const result = await db.query(
    `INSERT INTO public.transaction_other_parties
       (transaction_id, budget_id, direction, name, document, document_type, bank_code, ispb, branch, account_number)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     ON CONFLICT (transaction_id) DO NOTHING`,
    [
      transactionId,
      budgetId,
      party.direction,
      party.name,
      party.document,
      party.documentType,
      party.bankCode,
      party.ispb,
      party.branch,
      party.accountNumber,
    ],
  );
  return result.rowCount === 1;
}

/** A stored transaction the backfill may still have something to write for. */
export interface BackfillCandidate {
  id: string;
  budget_id: string;
  amount: string;
  import_id: string | null;
  import_payee_name: string | null;
  import_payee_name_original: string | null;
  metadata: unknown;
  /** A `statement_rows` row is missing and the metadata is a parsed file row. */
  needs_row: boolean;
  /** No other party yet, and no bank connection that would give one. */
  needs_party: boolean;
}

/**
 * Candidates after `afterId`, in id order. The SQL only narrows: the pure
 * reading (`domain/statement-row.ts`) decides what is written.
 */
export async function listStatementBackfillCandidates(db: Queryable, afterId: string, limit: number): Promise<BackfillCandidate[]> {
  const result = await db.query<BackfillCandidate>(
    `SELECT * FROM (
       SELECT t.id, t.budget_id, t.amount::text AS amount, t.import_id, t.import_payee_name, t.import_payee_name_original, t.metadata,
              (jsonb_typeof(t.metadata->'source') IS NOT DISTINCT FROM 'string'
                 AND NOT EXISTS (SELECT 1 FROM public.statement_rows s WHERE s.transaction_id = t.id)) AS needs_row,
              (NOT EXISTS (SELECT 1 FROM public.transaction_other_parties p WHERE p.transaction_id = t.id)
                 AND NOT EXISTS (SELECT 1 FROM public.connection_transactions c WHERE c.transaction_id = t.id)
                 AND (t.metadata->>'source' = 'contabilizei'
                      OR concat_ws(' ', t.metadata->>'description', t.import_payee_name_original, t.import_payee_name)
                         ~* '(ag[eê]ncia:.*conta:|(pix|ted|doc|transfer[eê]ncia)\\s+(enviad|recebid))')) AS needs_party
         FROM public.transactions t
        WHERE t.id > $1
     ) candidates
     WHERE needs_row OR needs_party
     ORDER BY id
     LIMIT $2`,
    [afterId, limit],
  );
  return result.rows;
}
