/**
 * SQL of the statement-file backfill and of `statement_rows`. A row already there
 * only gains the file's own words for the other party (0029) when it lacks them,
 * so an import or a backfill run again writes nothing.
 * The other party is written through `./bank-identity-fill` (on change only, so
 * a run again bumps no budget revision).
 */

import type { PartyDirection } from '@shared/domain/bank-identity';

import type { Queryable } from '../../core/db';
import type { StatementRow } from '../domain/statement-row';
import { jsTrim } from './bank-fields';

const sentText = (key: string): string =>
  `CASE WHEN jsonb_typeof(t.metadata->'counterparty'->'${key}') = 'string' THEN t.metadata->'counterparty'->>'${key}' END`;

const COUNTERPARTY = 'counterparty_name, counterparty_document, counterparty_agency, counterparty_account';

/**
 * Over `transactions t`, a parsed file row: its `statement_rows` row is missing, or was written before it kept the other party as the
 * parser wrote it (0029) and there is a text to write: what `statementRowOf` leaves out must not count, or the row would lack it for ever.
 */
export const STATEMENT_ROW_LACKING_SQL = `(jsonb_typeof(t.metadata->'source') IS NOT DISTINCT FROM 'string'
              AND NOT EXISTS (SELECT 1 FROM public.statement_rows s WHERE s.transaction_id = t.id
                AND (num_nonnulls(${COUNTERPARTY.replaceAll('counterparty', 's.counterparty')}) > 0
                     OR ${jsTrim(`concat(${['name', 'document', 'agency', 'account'].map(sentText).join(', ')})`)} = '')))`;

/** True when the row was written. */
export async function insertStatementRow(db: Queryable, transactionId: string, budgetId: string, row: StatementRow): Promise<boolean> {
  const result = await db.query(
    `INSERT INTO public.statement_rows AS s
       (transaction_id, budget_id, source, line_number, original_line, description, external_id, card, entry_type, ${COUNTERPARTY})
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
     ON CONFLICT (transaction_id) DO UPDATE SET (${COUNTERPARTY}) = (SELECT ${COUNTERPARTY.replaceAll('counterparty', 'EXCLUDED.counterparty')})
      WHERE num_nonnulls(${COUNTERPARTY.replaceAll('counterparty', 's.counterparty')}) = 0
        AND num_nonnulls(${COUNTERPARTY.replaceAll('counterparty', 'EXCLUDED.counterparty')}) > 0`,
    [
      transactionId, budgetId, row.source, row.line_number, row.original_line, row.description, row.external_id, row.card, row.entry_type,
      row.counterparty_name, row.counterparty_document, row.counterparty_agency, row.counterparty_account,
    ],
  );
  return result.rowCount === 1;
}

/** Run `write` so that its failure undoes only what it wrote and the transaction stays usable; the error, or null. */
export async function undoneOnError(db: Queryable, write: () => Promise<void>): Promise<Error | null> {
  await db.query('SAVEPOINT statement_facts');
  let failure: Error | null = null;
  try {
    await write();
  } catch (err) {
    failure = err instanceof Error ? err : new Error(String(err));
    await db.query('ROLLBACK TO SAVEPOINT statement_facts');
  }
  await db.query('RELEASE SAVEPOINT statement_facts');
  return failure;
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
  /** `STATEMENT_ROW_LACKING_SQL`. */
  needs_row: boolean;
  /**
   * No bank connection, so the other party is the file's to say: there is one stored, or the text may name one. (A bank
   * link is never taken off a transaction, so an unlinked row's party never came from a bank.)
   */
  reads_party: boolean;
  /** The side the stored party is on; null when there is none. */
  party_direction: PartyDirection | null;
}

/** The SQL only narrows: the pure reading (`domain/statement-row.ts`) decides what is written. */
const candidates = (where: string): string => `
  SELECT * FROM (
    SELECT t.id, t.budget_id, t.amount::text AS amount, t.import_id, t.import_payee_name, t.import_payee_name_original, t.metadata,
           p.direction AS party_direction,
           ${STATEMENT_ROW_LACKING_SQL} AS needs_row,
           (NOT EXISTS (SELECT 1 FROM public.connection_transactions c WHERE c.transaction_id = t.id)
              AND (p.transaction_id IS NOT NULL
                   OR t.metadata->>'source' = 'contabilizei'
                   OR concat_ws(' ', t.metadata->>'description', t.import_payee_name_original, t.import_payee_name)
                      ~* '(ag[eê]ncia:.*conta:|(pix|ted|doc|transfer[eê]ncia)\\s+(enviad|recebid))')) AS reads_party
      FROM public.transactions t
      LEFT JOIN public.transaction_other_parties p ON p.transaction_id = t.id
     ${where}
  ) candidates
  WHERE needs_row OR reads_party`;

/** Budgets with at least one candidate, in id order. */
export async function listStatementBackfillBudgets(db: Queryable): Promise<string[]> {
  const result = await db.query<{ budget_id: string }>(`SELECT DISTINCT budget_id FROM (${candidates('')}) all_candidates ORDER BY 1`);
  return result.rows.map((r) => r.budget_id);
}

/** The budget's candidates after `afterId`, in id order. */
export async function listStatementBackfillCandidates(db: Queryable, budgetId: string, afterId: string, limit: number): Promise<BackfillCandidate[]> {
  const result = await db.query<BackfillCandidate>(`${candidates('WHERE t.budget_id = $1 AND t.id > $2')} ORDER BY id LIMIT $3`, [budgetId, afterId, limit]);
  return result.rows;
}
