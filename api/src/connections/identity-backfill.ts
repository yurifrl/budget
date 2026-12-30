/**
 * Fills the typed bank columns of rows imported before they existed, from the JSON each row still keeps:
 *  - `raw_payload` -> the provider's own tables, both sides of the payment, the other party and `bank_text`;
 *  - `last_synced_payload` -> `synced_*`;
 *  - our own side of a bank account's rows -> the empty fields of the identity of the account linked to it (the account object itself is not stored; the
 *    next sync reads it).
 *
 * It writes only what differs, so running it again changes nothing. The worker runs it at start for the rows still missing
 * their columns; `all` goes over every row, for after a change in how the object is read.
 */
import type { Pool } from 'pg';

import { withTransaction } from '../core/db';
import { isBackfillDone, recordBackfill } from './backfill-record';
import { rawBankText } from './bank-text';
import { holderOf, providersWithTables, providerTables, saveAccountIdentity, saveProviderRowsEach, settleSides } from './provider-rows';

export interface BackfillResult {
  /** Rows looked at. */
  rows: number;
  /** Rows with at least one column written. */
  changed: number;
  /** Writes that failed, each left as it was: a row, or the rest of a budget (the next run takes it up again). */
  failed: number;
  /** Budgets not gone through to the end (counted in `failed` too). */
  stopped: number;
  /** Accounts whose identity gained a field. */
  accounts: number;
}

/** Rows per hold of the import lock: short, because a person renaming an account or importing a file waits 5 s for it. */
const BATCH = 100;

interface StoredRow {
  transaction_id: string;
  provider: string;
  raw_payload: unknown;
  /** The bank account the row came from. */
  external_account_id: string | null;
  /** What the sync last wrote; the row's own amount may since have been edited. */
  amount: number;
}

export const backfillBankIdentity = (db: Pool, opts: { all?: boolean; batch?: number } = {}): Promise<BackfillResult> => backfill(db, opts);

/** `once`: skip the budgets on record as done, and record each one as it is finished. */
async function backfill(db: Pool, opts: { all?: boolean; batch?: number; once?: boolean }): Promise<BackfillResult> {
  const { ledger } = await import('../budget');
  const batch = opts.batch ?? BATCH;
  const result: BackfillResult = { rows: 0, changed: 0, failed: 0, stopped: 0, accounts: 0 };

  const typed = providersWithTables()
    .map((provider) => `(cs.provider = '${provider}' AND NOT EXISTS (SELECT 1 FROM ${providerTables(provider)!.transactions} p WHERE p.transaction_id = cs.transaction_id))`)
    .join(' OR ');
  const missing = `((jsonb_typeof(cs.raw_payload) = 'object' AND (${typed}))
      OR (cs.synced_date IS NULL AND cs.last_synced_payload->>'date' IS NOT NULL)
      OR (cs.bank_text IS NULL AND jsonb_typeof(cs.raw_payload->'description') = 'string' AND btrim(cs.raw_payload->>'description') <> ''))`;
  const scope = opts.all ? 'true' : missing;

  const budgets = await db.query<{ budget_id: string }>(`SELECT DISTINCT budget_id FROM connection_transactions ORDER BY 1`);
  for (const { budget_id: budgetId } of budgets.rows) {
    try {
      if (opts.once && (await isBackfillDone(db, budgetId))) continue;
      await fillBudget(budgetId);
    } catch (err) {
      result.failed += 1;
      result.stopped += 1;
      console.warn(`bank identity backfill: budget ${budgetId} stopped: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return result;

  async function fillBudget(budgetId: string): Promise<void> {
    let after = '';
    for (;;) {
      const page = await withTransaction(db, async (client) => {
        // The bank sync and a rule apply write these rows too: exclusive, so neither overlaps a batch and no older object
        // can overwrite a newer one. A batch is short.
        await ledger.lockBudgetImportWrites(client, [budgetId], 'exclusive');
        const { rows } = await client.query<StoredRow>(
          `SELECT cs.transaction_id, cs.provider, cs.raw_payload,
                  cs.raw_payload->>'accountId' AS external_account_id,
                  COALESCE(cs.synced_amount, CASE WHEN jsonb_typeof(cs.last_synced_payload->'amount') = 'number'
                    THEN (cs.last_synced_payload->>'amount')::numeric::bigint END, t.amount) AS amount
             FROM connection_transactions cs JOIN transactions t ON t.id = cs.transaction_id
            WHERE cs.budget_id = $1 AND cs.transaction_id > $2 AND ${scope}
            ORDER BY cs.transaction_id LIMIT $3`,
          [budgetId, after, batch],
        );
        const counts = { changed: 0, failed: 0 };
        const rowFailed = (id: string, err: unknown) => {
          counts.failed += 1;
          console.warn(`bank identity backfill: row ${id} failed: ${err instanceof Error ? err.message : String(err)}`);
        };
        // Read once per batch and bank account: what the batches before wrote may have named the holder.
        const holders = new Map<string, Awaited<ReturnType<typeof holderOf>>>();
        for (const row of rows) {
          const key = `${row.provider}:${row.external_account_id}`;
          if (row.external_account_id !== null && !holders.has(key)) {
            holders.set(key, await holderOf(client, { provider: row.provider, budgetId, externalId: row.external_account_id }));
          }
          await client.query('SAVEPOINT backfill_row');
          try {
            const synced = await client.query(
              `UPDATE connection_transactions cs
                  SET synced_date = n.date, synced_amount = n.amount, synced_memo = n.memo, synced_payee_name = n.payee, bank_text = n.text
                 FROM (SELECT (j.synced->>'date')::date AS date, (j.synced->>'amount')::numeric::bigint AS amount,
                              j.synced->>'memo' AS memo, j.synced->>'payee' AS payee, coalesce(s.bank_text, $2) AS text
                         FROM connection_transactions s
                         -- A row without the JSON (a local copy of production) keeps the columns it has.
                        CROSS JOIN LATERAL (SELECT CASE WHEN s.last_synced_payload ? 'date' THEN s.last_synced_payload
                          ELSE jsonb_build_object('date', s.synced_date, 'amount', s.synced_amount, 'memo', s.synced_memo, 'payee', s.synced_payee_name) END AS synced) j
                        WHERE s.transaction_id = $1) n
                WHERE cs.transaction_id = $1
                  AND (cs.synced_date, cs.synced_amount, cs.synced_memo, cs.synced_payee_name, cs.bank_text)
                      IS DISTINCT FROM (n.date, n.amount, n.memo, n.payee, n.text)`,
              [row.transaction_id, rawBankText(row.raw_payload) || null],
            );
            const typedChanged =
              typeof row.raw_payload === 'object' &&
              row.raw_payload !== null &&
              (await saveProviderRowsEach(
                client,
                ledger,
                { provider: row.provider, budgetId, holder: holders.get(key) ?? null },
                [{ transactionId: row.transaction_id, amount: Number(row.amount), raw: row.raw_payload }],
                { onFailed: rowFailed },
              )) > 0;
            if (synced.rowCount === 1 || typedChanged) counts.changed += 1;
          } catch (err) {
            await client.query('ROLLBACK TO SAVEPOINT backfill_row');
            rowFailed(row.transaction_id, err);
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

    // Every run, also with no row missing: it is cheap, and a run that stopped before it is made good.
    result.accounts += await withTransaction(db, async (client) => {
      await ledger.lockBudgetImportWrites(client, [budgetId], 'exclusive');
      // Under the lock no sync is half-way, and from here on nobody reads the JSON, so the sides below are the stored ones.
      if (opts.once) await recordBackfill(client, budgetId);
      const { rows: linked } = await client.query<{ id: string; provider: string; external_account_id: string }>(
        `SELECT a.id, c.provider, a.external_account_id FROM accounts a JOIN connections c ON c.id = a.connection_id
          WHERE a.budget_id = $1 AND a.external_account_id IS NOT NULL AND NOT a.deleted ORDER BY a.id`,
        [budgetId],
      );
      let filled = 0;
      for (const { id, provider, external_account_id: externalId } of linked) {
        if (await saveAccountIdentity(client, ledger.saveBankAccountIdentity, id, { provider, budgetId, externalId })) filled += 1;
      }
      for (const provider of providersWithTables()) {
        const { transactions, account } = providerTables(provider)!;
        const { rows: banks } = await client.query<{ id: string }>(
          `SELECT DISTINCT ${account} AS id FROM ${transactions} WHERE budget_id = $1 AND ${account} IS NOT NULL ORDER BY 1`,
          [budgetId],
        );
        for (const bank of banks) {
          await settleSides(client, ledger, { provider, budgetId, externalId: bank.id }, {
            onFailed: (id, err) => {
              result.failed += 1;
              console.warn(`bank identity backfill: row ${id} failed: ${err instanceof Error ? err.message : String(err)}`);
            },
          });
        }
      }
      return filled;
    });
  }
}

/**
 * The full backfill, once per budget: rows an older version wrote after their columns were filled still show its values, and
 * readers look in the JSON for what a budget may still lack (`backfill-record.ts`). Null when it was done before. A budget that
 * stopped half-way is done again at the next start, the finished ones are not; a single row that cannot be written does not hold
 * its budget back, or it would run for ever. Two workers at once do the work twice and change nothing the second time.
 */
export async function backfillBankIdentityOnce(db: Pool, opts: { batch?: number } = {}): Promise<BackfillResult | null> {
  if (await isBackfillDone(db, null)) return null;
  const result = await backfill(db, { ...opts, all: true, once: true });
  if (result.stopped === 0) await recordBackfill(db, null, result);
  return result;
}
