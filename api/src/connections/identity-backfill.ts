/**
 * Fills the typed bank columns of rows imported before they existed, from the JSON each row still keeps:
 *  - `raw_payload` -> the provider's own tables, the other party and `bank_text`;
 *  - `last_synced_payload` -> `synced_*`;
 *  - our own side of an account's rows -> the empty fields of its identity (the account object itself is not stored; the
 *    next sync reads it).
 *
 * It writes only what differs, so running it again changes nothing. The worker runs it at start for the rows still missing
 * their columns; `all` goes over every row, for after a change in how the object is read.
 */
import type { Pool } from 'pg';

import { withTransaction } from '../core/db';
import { rawBankText } from './bank-text';
import { providersWithTables, providerTables, saveAccountIdentity, saveProviderRow } from './provider-rows';

export interface BackfillResult {
  /** Rows looked at. */
  rows: number;
  /** Rows with at least one column written. */
  changed: number;
  /** Rows whose write failed; each left as it was. */
  failed: number;
  /** Accounts whose identity gained a field. */
  accounts: number;
}

const BATCH = 500;

interface StoredRow {
  transaction_id: string;
  provider: string;
  raw_payload: unknown;
  /** What the sync last wrote; the row's own amount may since have been edited. */
  amount: number;
}

export async function backfillBankIdentity(db: Pool, opts: { all?: boolean; batch?: number } = {}): Promise<BackfillResult> {
  const { ledger } = await import('../budget');
  const batch = opts.batch ?? BATCH;
  const result: BackfillResult = { rows: 0, changed: 0, failed: 0, accounts: 0 };

  const typed = providersWithTables()
    .map((provider) => `(cs.provider = '${provider}' AND NOT EXISTS (SELECT 1 FROM ${providerTables(provider)!.transactions} p WHERE p.transaction_id = cs.transaction_id))`)
    .join(' OR ');
  const missing = `((jsonb_typeof(cs.raw_payload) = 'object' AND (${typed}))
      OR (cs.synced_date IS NULL AND cs.last_synced_payload ? 'date')
      OR (cs.bank_text IS NULL AND btrim(cs.raw_payload->>'description') <> ''))`;
  const scope = opts.all ? 'true' : missing;

  const budgets = await db.query<{ budget_id: string }>(`SELECT DISTINCT cs.budget_id FROM connection_transactions cs WHERE ${scope} ORDER BY 1`);
  for (const { budget_id: budgetId } of budgets.rows) {
    let after = '';
    for (;;) {
      const page = await withTransaction(db, async (client) => {
        // The bank sync and a rule apply write these rows too: exclusive, so neither overlaps a batch and no older object
        // can overwrite a newer one. A batch is short.
        await ledger.lockBudgetImportWrites(client, [budgetId], 'exclusive');
        const { rows } = await client.query<StoredRow>(
          `SELECT cs.transaction_id, cs.provider, cs.raw_payload,
                  CASE WHEN jsonb_typeof(cs.last_synced_payload->'amount') = 'number'
                       THEN (cs.last_synced_payload->>'amount')::numeric::bigint ELSE t.amount END AS amount
             FROM connection_transactions cs JOIN transactions t ON t.id = cs.transaction_id
            WHERE cs.budget_id = $1 AND cs.transaction_id > $2 AND ${scope}
            ORDER BY cs.transaction_id LIMIT $3`,
          [budgetId, after, batch],
        );
        const counts = { changed: 0, failed: 0 };
        for (const row of rows) {
          await client.query('SAVEPOINT backfill_row');
          try {
            const synced = await client.query(
              `UPDATE connection_transactions cs
                  SET synced_date = n.date, synced_amount = n.amount, synced_memo = n.memo, synced_payee_name = n.payee, bank_text = n.text
                 FROM (SELECT (s.last_synced_payload->>'date')::date AS date, (s.last_synced_payload->>'amount')::numeric::bigint AS amount,
                              s.last_synced_payload->>'memo' AS memo, s.last_synced_payload->>'payee' AS payee,
                              coalesce(s.bank_text, $2) AS text
                         FROM connection_transactions s WHERE s.transaction_id = $1) n
                WHERE cs.transaction_id = $1
                  AND (cs.synced_date, cs.synced_amount, cs.synced_memo, cs.synced_payee_name, cs.bank_text)
                      IS DISTINCT FROM (n.date, n.amount, n.memo, n.payee, n.text)`,
              [row.transaction_id, rawBankText(row.raw_payload) || null],
            );
            const typedChanged =
              typeof row.raw_payload === 'object' &&
              row.raw_payload !== null &&
              (await saveProviderRow(client, ledger, {
                provider: row.provider,
                transactionId: row.transaction_id,
                budgetId,
                amount: Number(row.amount),
                raw: row.raw_payload,
              }));
            if (synced.rowCount === 1 || typedChanged) counts.changed += 1;
          } catch (err) {
            await client.query('ROLLBACK TO SAVEPOINT backfill_row');
            counts.failed += 1;
            console.warn(`bank identity backfill: row ${row.transaction_id} failed: ${err instanceof Error ? err.message : String(err)}`);
          }
          await client.query('RELEASE SAVEPOINT backfill_row');
        }
        return { ...counts, size: rows.length, last: rows.at(-1)?.transaction_id };
      });
      result.rows += page.size;
      result.changed += page.changed;
      result.failed += page.failed;
      if (page.last === undefined || page.size < batch) break;
      after = page.last;
    }

    result.accounts += await withTransaction(db, async (client) => {
      await ledger.lockBudgetImportWrites(client, [budgetId], 'exclusive');
      const { rows: accounts } = await client.query<{ id: string; provider: string }>(
        `SELECT DISTINCT t.account_id AS id, cs.provider
           FROM connection_transactions cs JOIN transactions t ON t.id = cs.transaction_id
          WHERE cs.budget_id = $1 ORDER BY 1, 2`,
        [budgetId],
      );
      let filled = 0;
      for (const account of accounts) {
        if (await saveAccountIdentity(client, ledger.saveBankAccountIdentity, { ...account, budgetId })) filled += 1;
      }
      return filled;
    });
  }
  return result;
}
