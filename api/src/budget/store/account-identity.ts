/**
 * Budget store: account_identities (who holds an account, at which bank). SQL
 * only. The values are in the stored form of `@shared/domain/bank-identity`;
 * the callers normalize them (the table's CHECKs refuse anything else).
 */
import type { accountIdentitySchema } from '@shared/contracts/budget/outputs';
import type { z } from '@shared/zod';
import type { Queryable } from '../../core/db';

/** The identity columns, exactly as the contract carries them. */
export type AccountIdentityRow = z.infer<typeof accountIdentitySchema>;

const COLUMNS = [
  'document',
  'document_type',
  'document_source',
  'bank_code',
  'ispb',
  'bank_source',
  'branch',
  'branch_source',
  'account_number',
  'account_number_source',
  'holder_name',
  'holder_name_source',
] as const satisfies readonly (keyof AccountIdentityRow)[];

const SELECT_COLUMNS = COLUMNS.map((column) => `i.${column}`).join(', ');

/**
 * The identity of a live account of the budget, every column null when it has
 * no row yet; undefined when the account is not there.
 */
export async function getAccountIdentity(db: Queryable, budgetId: string, accountId: string): Promise<AccountIdentityRow | undefined> {
  const r = await db.query<AccountIdentityRow>(
    `SELECT ${SELECT_COLUMNS}
       FROM accounts a LEFT JOIN account_identities i ON i.account_id = a.id
      WHERE a.id = $1 AND a.budget_id = $2 AND NOT a.deleted`,
    [accountId, budgetId],
  );
  return r.rows[0];
}

/** The account's identity row, created empty if missing, locked until the caller's transaction ends. */
export async function lockAccountIdentity(db: Queryable, budgetId: string, accountId: string): Promise<AccountIdentityRow> {
  await db.query('INSERT INTO account_identities (account_id, budget_id) VALUES ($1, $2) ON CONFLICT (account_id) DO NOTHING', [
    accountId,
    budgetId,
  ]);
  const r = await db.query<AccountIdentityRow>(`SELECT ${SELECT_COLUMNS} FROM account_identities i WHERE i.account_id = $1 FOR UPDATE`, [
    accountId,
  ]);
  return r.rows[0]!;
}

/**
 * For an edit that locks more than the account's row: the identity row, then the account's, before the budget's. Every other
 * writer takes them in this order (the budget's last, by its revision bump at COMMIT).
 */
export async function lockIdentityThenAccount(db: Queryable, accountId: string): Promise<void> {
  await db.query('SELECT 1 FROM account_identities WHERE account_id = $1 FOR UPDATE', [accountId]);
  await db.query('SELECT 1 FROM accounts WHERE id = $1 FOR NO KEY UPDATE', [accountId]);
}

/** Write only the given columns, so a sync writing the other fields is not undone. */
export async function updateAccountIdentity(db: Queryable, accountId: string, patch: Partial<AccountIdentityRow>): Promise<void> {
  const columns = COLUMNS.filter((column) => patch[column] !== undefined);
  if (columns.length === 0) return;
  await db.query(
    `UPDATE account_identities SET ${columns.map((column, i) => `${column} = $${i + 2}`).join(', ')}, updated_at = now() WHERE account_id = $1`,
    [accountId, ...columns.map((column) => patch[column])],
  );
}

/** Run the deferred revision bump here, under the caller's lock timeout, instead of at COMMIT where a timeout is a 500. */
export async function bumpRevisionNow(db: Queryable): Promise<void> {
  await db.query('SET CONSTRAINTS ALL IMMEDIATE');
}

/** Restore: the identity of an account that was just inserted. */
export async function insertAccountIdentity(db: Queryable, budgetId: string, accountId: string, identity: AccountIdentityRow): Promise<void> {
  await db.query(
    `INSERT INTO account_identities (account_id, budget_id, ${COLUMNS.join(', ')})
       VALUES ($1, $2, ${COLUMNS.map((_, i) => `$${i + 3}`).join(', ')})`,
    [accountId, budgetId, ...COLUMNS.map((column) => identity[column])],
  );
}

/** The documents of the holders of the budget's accounts, each once. */
export async function listOwnDocuments(db: Queryable, budgetId: string): Promise<string[]> {
  const r = await db.query<{ document: string }>(
    `SELECT DISTINCT i.document FROM account_identities i JOIN accounts a ON a.id = i.account_id
      WHERE i.budget_id = $1 AND NOT a.deleted AND i.document IS NOT NULL ORDER BY i.document`,
    [budgetId],
  );
  return r.rows.map((row) => row.document);
}

/** Export: every identity of the budget, by account id. */
export async function listAccountIdentities(db: Queryable, budgetId: string): Promise<Map<string, AccountIdentityRow>> {
  const r = await db.query<AccountIdentityRow & { account_id: string }>(
    `SELECT i.account_id, ${SELECT_COLUMNS} FROM account_identities i WHERE i.budget_id = $1`,
    [budgetId],
  );
  return new Map(r.rows.map(({ account_id, ...identity }) => [account_id, identity]));
}
