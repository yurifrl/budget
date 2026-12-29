/**
 * Is anything in the stored provider objects without a column, and did the backfill reach every row? Read before
 * `raw_payload` is dropped. Key paths and counts only, never a value.
 */
import type { Queryable } from '../core/db';
import { PLUGGY_KEY_COLUMNS } from './adapters/pluggy/columns';

export interface KeyPath {
  path: string;
  /** Rows that have the key at all, whatever its value. */
  present: number;
  /** Rows where it holds something: not null, "", {} or []. */
  filled: number;
  /** Its column, or null when nothing keeps it. */
  column: string | null;
}

export interface BankIdentityReport {
  /** Pluggy rows with a stored object. */
  objects: number;
  /** Every key path found, plus the modelled ones never sent (0 / 0). */
  paths: KeyPath[];
  /** Filled paths with no column: their data would be lost. */
  unmodelled: string[];
  /**
   * Objects with a payer (money in) or receiver (money out) that has any field filled, and how many have their row; the rest
   * did not show which side is ours. `swapped`: rows where the holder was on the side the sign gives to the other party.
   */
  other_party: { objects: number; rows: number; swapped: number };
  /** Accounts linked to a bank, and which identity fields each has. */
  accounts: { id: string; name: string; fields: string[] }[];
}

const PATHS_SQL = `
  WITH RECURSIVE walk(id, path, value) AS (
    SELECT transaction_id, '', raw_payload FROM connection_transactions
     WHERE provider = 'pluggy' AND jsonb_typeof(raw_payload) = 'object'
    UNION ALL
    SELECT w.id, CASE WHEN w.path = '' THEN e.key WHEN e.key = '[]' THEN w.path || '[]' ELSE w.path || '.' || e.key END, e.value
      FROM walk w, LATERAL (
        SELECT key, value FROM jsonb_each(CASE WHEN jsonb_typeof(w.value) = 'object' THEN w.value ELSE '{}' END)
        UNION ALL
        SELECT '[]', value FROM jsonb_array_elements(CASE WHEN jsonb_typeof(w.value) = 'array' THEN w.value ELSE '[]' END)
      ) e
  )
  SELECT path, count(DISTINCT id)::int AS present,
         count(DISTINCT id) FILTER (WHERE value NOT IN ('null', '""', '{}', '[]'))::int AS filled,
         bool_or(jsonb_typeof(value) IN ('object', 'array') AND value NOT IN ('{}', '[]')) AS branches
    FROM walk WHERE path <> '' GROUP BY path ORDER BY path`;

export async function bankIdentityReport(db: Queryable): Promise<BankIdentityReport> {
  const found = await db.query<{ path: string; present: number; filled: number; branches: boolean }>(PATHS_SQL);
  const paths: KeyPath[] = [];
  const seen = new Set<string>();
  for (const { path, present, filled, branches } of found.rows) {
    seen.add(path);
    // A key that only holds other keys is described by them.
    if (branches && !PLUGGY_KEY_COLUMNS.has(path)) continue;
    paths.push({ path, present, filled, column: PLUGGY_KEY_COLUMNS.get(path) ?? null });
  }
  for (const [path, column] of PLUGGY_KEY_COLUMNS) if (!seen.has(path)) paths.push({ path, present: 0, filled: 0, column });
  paths.sort((a, b) => (a.path < b.path ? -1 : 1));

  const counts = await db.query<{ objects: number; with_party: number; party_rows: number; swapped: number }>(
    `SELECT count(*)::int AS objects,
            count(*) FILTER (WHERE p.has_party)::int AS with_party,
            count(*) FILTER (WHERE p.has_party AND o.transaction_id IS NOT NULL)::int AS party_rows,
            count(*) FILTER (WHERE o.direction <> s.expected)::int AS swapped
       FROM connection_transactions cs
       JOIN transactions t ON t.id = cs.transaction_id
       LEFT JOIN transaction_other_parties o ON o.transaction_id = cs.transaction_id
       CROSS JOIN LATERAL (
         SELECT CASE WHEN coalesce(cs.synced_amount, t.amount) >= 0 THEN 'payer' ELSE 'receiver' END AS expected) s
       CROSS JOIN LATERAL (SELECT cs.raw_payload->'paymentData'->s.expected AS side) e
       CROSS JOIN LATERAL (
         SELECT coalesce(nullif(btrim(coalesce(e.side->>'name', '')), ''), nullif(e.side->>'accountNumber', ''), nullif(e.side->>'branchNumber', ''),
                         nullif(e.side->>'routingNumber', ''), nullif(e.side->>'routingNumberISPB', ''),
                         nullif(e.side->'documentNumber'->>'value', '')) IS NOT NULL AS has_party) p
      WHERE cs.provider = 'pluggy' AND jsonb_typeof(cs.raw_payload) = 'object'`,
  );
  const accounts = await db.query<{ id: string; name: string; fields: string[] }>(
    `SELECT a.id, a.name,
            array_remove(ARRAY[
              CASE WHEN i.document IS NOT NULL THEN 'document' END,
              CASE WHEN coalesce(i.bank_code, i.ispb) IS NOT NULL THEN 'bank' END,
              CASE WHEN i.branch IS NOT NULL THEN 'branch' END,
              CASE WHEN i.account_number IS NOT NULL THEN 'account_number' END,
              CASE WHEN i.holder_name IS NOT NULL THEN 'holder_name' END], NULL) AS fields
       FROM accounts a LEFT JOIN account_identities i ON i.account_id = a.id
      WHERE a.external_account_id IS NOT NULL AND NOT a.deleted ORDER BY a.name, a.id`,
  );
  const { objects, with_party, party_rows, swapped } = counts.rows[0]!;
  return {
    objects,
    paths,
    unmodelled: paths.filter((p) => p.filled > 0 && p.column === null).map((p) => p.path),
    other_party: { objects: with_party, rows: party_rows, swapped },
    accounts: accounts.rows,
  };
}
