/**
 * Budget store: what a bank says about who is who (`account_identities`, `transaction_other_parties`, migration 0014),
 * written by the bank sync and its backfill through the ledger API. Values come in stored form
 * (`@shared/domain/bank-identity`). Every statement writes only when something changes: these tables bump the budget
 * revision, and a needless write makes every client fetch again.
 */
import type { AccountIdentity, OtherParty } from '@shared/domain/bank-identity';

import type { Queryable } from '../../core/db';

/** Record the other side of transactions of one budget, each at most once. Returns the ids of those that changed. */
export async function saveOtherParties(
  db: Queryable,
  budgetId: string,
  rows: readonly { transactionId: string; party: OtherParty }[],
): Promise<string[]> {
  if (rows.length === 0) return [];
  const res = await db.query<{ transaction_id: string }>(
    `INSERT INTO transaction_other_parties AS o
       (transaction_id, budget_id, direction, name, document, document_type, bank_code, ispb, branch, account_number)
     SELECT r."transactionId", $2, p.direction, p.name, p.document, p."documentType", p."bankCode", p.ispb, p.branch, p."accountNumber"
       FROM jsonb_to_recordset($1::jsonb) AS r("transactionId" text, party jsonb),
            jsonb_to_record(r.party) AS p(direction text, name text, document text, "documentType" text, "bankCode" text, ispb text,
                                          branch text, "accountNumber" text)
     ON CONFLICT (transaction_id) DO UPDATE
       SET direction = EXCLUDED.direction, name = EXCLUDED.name, document = EXCLUDED.document, document_type = EXCLUDED.document_type,
           bank_code = EXCLUDED.bank_code, ispb = EXCLUDED.ispb, branch = EXCLUDED.branch, account_number = EXCLUDED.account_number,
           updated_at = now()
     WHERE o.budget_id = EXCLUDED.budget_id
       AND (o.direction, o.name, o.document, o.document_type, o.bank_code, o.ispb, o.branch, o.account_number) IS DISTINCT FROM
           (EXCLUDED.direction, EXCLUDED.name, EXCLUDED.document, EXCLUDED.document_type, EXCLUDED.bank_code, EXCLUDED.ispb,
            EXCLUDED.branch, EXCLUDED.account_number)
     RETURNING o.transaction_id`,
    [JSON.stringify(rows), budgetId],
  );
  return res.rows.map((row) => row.transaction_id);
}

/** Record the other side of a transaction. Returns whether anything changed. */
export async function saveOtherParty(db: Queryable, budgetId: string, transactionId: string, party: OtherParty): Promise<boolean> {
  return (await saveOtherParties(db, budgetId, [{ transactionId, party }])).length === 1;
}

/** Returns the ids of the transactions that had one. */
export async function deleteOtherParties(db: Queryable, budgetId: string, transactionIds: readonly string[]): Promise<string[]> {
  if (transactionIds.length === 0) return [];
  const res = await db.query<{ transaction_id: string }>(
    'DELETE FROM transaction_other_parties WHERE transaction_id = ANY($1::text[]) AND budget_id = $2 RETURNING transaction_id',
    [transactionIds, budgetId],
  );
  return res.rows.map((row) => row.transaction_id);
}

export async function deleteOtherParty(db: Queryable, budgetId: string, transactionId: string): Promise<boolean> {
  return (await deleteOtherParties(db, budgetId, [transactionId])).length === 1;
}

/**
 * Drop what the bank said about an account that is about to show another bank account (`externalAccountId`): the new one may
 * not send every field, and the old bank's must not stay next to it. The user's own values stay.
 */
export async function clearBankIdentityOnRelink(db: Queryable, accountId: string, externalAccountId: string): Promise<void> {
  const sets = IDENTITY_GROUPS.flatMap(([source, ...columns]) =>
    [...columns, source].map((column) => `${column} = CASE WHEN i.${source} = 'bank' THEN NULL ELSE i.${column} END`),
  );
  await db.query(
    `UPDATE account_identities i SET ${sets.join(', ')}, updated_at = now()
       FROM accounts a
      WHERE i.account_id = $1 AND a.id = i.account_id AND a.external_account_id IS DISTINCT FROM $2
        AND 'bank' IN (${IDENTITY_GROUPS.map(([source]) => `i.${source}`).join(', ')})`,
    [accountId, externalAccountId],
  );
}

/** Columns that share one source, with that source's column. */
const IDENTITY_GROUPS: readonly (readonly [source: string, ...columns: string[]])[] = [
  ['document_source', 'document', 'document_type'],
  ['bank_source', 'bank_code', 'ispb'],
  ['branch_source', 'branch'],
  ['account_number_source', 'account_number'],
  ['holder_name_source', 'holder_name'],
];

/**
 * Record what the bank says about an account, field by field. A field the user set, or cleared, is never touched; a field
 * the bank did not send keeps what is stored. `onlyMissing`: fill empty fields only (a value read from the account's rows
 * never replaces what the account object said). Returns whether anything changed.
 */
export async function saveBankAccountIdentity(
  db: Queryable,
  budgetId: string,
  accountId: string,
  identity: AccountIdentity,
  opts: { onlyMissing?: boolean } = {},
): Promise<boolean> {
  const values: Record<string, string | null> = {
    document: identity.document,
    document_type: identity.documentType,
    bank_code: identity.bankCode,
    ispb: identity.ispb,
    branch: identity.branch,
    account_number: identity.accountNumber,
    holder_name: identity.holderName,
  };
  const sent = IDENTITY_GROUPS.filter(([, ...columns]) => columns.some((column) => values[column] !== null));
  if (sent.length === 0) return false;
  const row: Record<string, string | null> = { account_id: accountId, budget_id: budgetId };
  const sets: string[] = [];
  const changes: string[] = [];
  for (const [source, ...columns] of sent) {
    row[source] = 'bank';
    for (const column of columns) row[column] = values[column]!;
    const stored = columns.map((column) => `i.${column}`).join(', ');
    const next = columns.map((column) => `EXCLUDED.${column}`).join(', ');
    const write = `(i.${source} IS DISTINCT FROM 'user' AND ${opts.onlyMissing ? `i.${source} IS NULL` : `ROW(${stored}) IS DISTINCT FROM ROW(${next})`})`;
    changes.push(write);
    for (const column of [source, ...columns]) sets.push(`${column} = CASE WHEN ${write} THEN EXCLUDED.${column} ELSE i.${column} END`);
  }
  const names = Object.keys(row);
  const res = await db.query(
    `INSERT INTO account_identities AS i (${names.join(', ')}) VALUES (${names.map((_, n) => `$${n + 1}`).join(', ')})
     ON CONFLICT (account_id) DO UPDATE SET ${sets.join(', ')}, updated_at = now()
     WHERE i.budget_id = EXCLUDED.budget_id AND (${changes.join(' OR ')})`,
    Object.values(row),
  );
  return res.rowCount === 1;
}
