/** `statement_rows`: the row of a statement file a transaction was imported from. */
import type { Queryable } from '../../core/db';
import type { StatementRow } from '../domain/statement-row';

/** For a transaction that was just inserted. */
export async function insertStatementRow(db: Queryable, transactionId: string, budgetId: string, row: StatementRow): Promise<void> {
  await db.query(
    `INSERT INTO public.statement_rows
       (transaction_id, budget_id, source, line_number, original_line, description, external_id, card, entry_type,
        counterparty_name, counterparty_document, counterparty_agency, counterparty_account)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
    [
      transactionId, budgetId, row.source, row.line_number, row.original_line, row.description, row.external_id, row.card, row.entry_type,
      row.counterparty_name, row.counterparty_document, row.counterparty_agency, row.counterparty_account,
    ],
  );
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
