/**
 * Budget store: what the identity matcher reads (../domain/identity-matcher.ts). SQL only. The normalized tables
 * (`account_identities`, `transaction_other_parties`) and the ledger, never a JSON column.
 */
import type { ComparableIdentity } from '@shared/domain/bank-identity';

import type { Queryable } from '../../core/db';
import { ACCOUNT_KIND_SQL, TRANSFER_PAIR_DAYS } from './transfers';

const IDENTITY_COLUMNS = (alias: string) => `${alias}.document, ${alias}.document_type AS "documentType", ${alias}.bank_code AS "bankCode",
            ${alias}.ispb, ${alias}.branch, ${alias}.account_number AS "accountNumber"`;

export interface IdentityAccountSql extends ComparableIdentity {
  id: string;
  name: string;
  kind: 'cash' | 'card' | 'other';
  deposit: boolean;
  institution: string | null;
  connection_id: string | null;
}

/**
 * The live accounts of the budget, also closed and off-budget ones, which an other party may be too. An account nobody gave
 * details of is here as well, with all of them null: it may be the one that is meant.
 */
export async function listIdentityAccounts(db: Queryable, budgetId: string): Promise<IdentityAccountSql[]> {
  const r = await db.query<IdentityAccountSql>(
    `SELECT a.id, a.name, ${ACCOUNT_KIND_SQL} AS kind, a.type IN ('checking', 'savings') AS deposit,
            COALESCE(NULLIF(btrim(a.institution), ''), c.institution) AS institution, a.connection_id, ${IDENTITY_COLUMNS('i')}
       FROM accounts a LEFT JOIN account_identities i ON i.account_id = a.id LEFT JOIN connections c ON c.id = a.connection_id
      WHERE a.budget_id = $1 AND NOT a.deleted
      ORDER BY a.id`,
    [budgetId],
  );
  return r.rows;
}

/** The other party of each of these rows; a row without one is absent. */
export async function listOtherParties(db: Queryable, budgetId: string, ids: readonly string[]): Promise<Map<string, ComparableIdentity>> {
  if (ids.length === 0) return new Map();
  const r = await db.query<ComparableIdentity & { id: string }>(
    `SELECT o.transaction_id AS id, ${IDENTITY_COLUMNS('o')}
       FROM transaction_other_parties o WHERE o.budget_id = $1 AND o.transaction_id = ANY($2::text[])`,
    [budgetId, ids],
  );
  return new Map(r.rows.map(({ id, ...party }) => [id, party]));
}

/** A row a person could link, with its other party (all null when it has none). */
export interface LinkableRowSql extends ComparableIdentity {
  id: string;
  account_id: string;
  amount: string;
  date: string;
  /** The row is a transfer to this account and waits for its other side. */
  waits_for: string | null;
}

/**
 * Live, without another side (no transfer yet, or one that waits), in an open on-budget account, not money out of a card, not split, and never answered "not a
 * transfer" (here or on Jev's suggestion). A category does not matter: a past row that has one is looked at too.
 */
const LINKABLE_SQL = `NOT t.deleted AND NOT t.upcoming AND t.amount <> 0
        AND t.transfer_transaction_id IS NULL
        AND NOT a.deleted AND NOT a.closed AND a.on_budget AND NOT (t.amount < 0 AND ${ACCOUNT_KIND_SQL} = 'card')
        AND NOT EXISTS (SELECT 1 FROM transfer_marks m WHERE m.transaction_id = t.id AND m.state = 'dismissed')
        AND NOT EXISTS (SELECT 1 FROM categorize_transfer_refusals r WHERE r.transaction_id = t.id AND r.budget_id = $1)
        AND NOT EXISTS (SELECT 1 FROM subtransactions s WHERE s.transaction_id = t.id AND NOT s.deleted)`;
const LINKABLE_COLUMNS = `t.id, t.account_id, t.amount::text AS amount, t.date::text AS date, t.transfer_account_id AS waits_for, ${IDENTITY_COLUMNS('o')}`;

/**
 * The linkable rows whose other party may be one of these accounts. This is part of every read of the register, so an other
 * party none of them can fit is dropped here: its document is another one than each account's, or a document is missing and
 * so is a branch or number (see `compareIdentity`, which decides). `amounts` keeps only rows of these absolute amounts.
 */
export async function listNamedRows(db: Queryable, budgetId: string, accounts: readonly ComparableIdentity[], amounts?: readonly number[]): Promise<LinkableRowSql[]> {
  const documents = accounts.flatMap((a) => a.document ?? []);
  const numbered = accounts.filter((a) => a.branch !== null && a.accountNumber !== null);
  if (documents.length === 0 && numbered.length === 0) return [];
  const r = await db.query<LinkableRowSql>(
    `WITH named AS MATERIALIZED (
       SELECT o.* FROM transaction_other_parties o
        WHERE o.budget_id = $1
          AND (o.document = ANY($2::text[])
               OR ($3::boolean AND o.document IS NOT NULL)
               OR (cardinality($2::text[]) > 0 AND strpos(o.document, '*') > 0)
               OR ($4::boolean AND o.document IS NULL AND num_nulls(o.branch, o.account_number) = 0)
               OR ($5::boolean AND num_nulls(o.branch, o.account_number) = 0))
     )
     SELECT ${LINKABLE_COLUMNS}
       FROM named o JOIN transactions t ON t.id = o.transaction_id JOIN accounts a ON a.id = t.account_id
      WHERE t.budget_id = $1 AND ($6::bigint[] IS NULL OR abs(t.amount) = ANY($6::bigint[])) AND ${LINKABLE_SQL}`,
    [
      budgetId,
      documents.filter((d) => !d.includes('*')),
      // An account's hidden document agrees with many.
      documents.some((d) => d.includes('*')),
      numbered.length > 0,
      numbered.some((a) => a.document === null),
      amounts ?? null,
    ],
  );
  return r.rows;
}

/** The linkable rows in `accountId` with one of these amounts, near one of these dates: each row once, however many want it. */
export async function listOppositeRows(
  db: Queryable,
  budgetId: string,
  wanted: readonly { accountId: string; amount: number; date: string }[],
): Promise<LinkableRowSql[]> {
  if (wanted.length === 0) return [];
  const r = await db.query<LinkableRowSql>(
    `WITH wanted AS MATERIALIZED (SELECT DISTINCT * FROM unnest($2::text[], $3::bigint[], $4::date[]) AS w(account_id, amount, date)),
     near AS MATERIALIZED (
       SELECT t.* FROM transactions t
        WHERE t.budget_id = $1
          AND EXISTS (SELECT 1 FROM wanted w WHERE w.account_id = t.account_id AND w.amount = t.amount AND abs(w.date - t.date) <= $5::int)
     )
     SELECT ${LINKABLE_COLUMNS}
       FROM near t JOIN accounts a ON a.id = t.account_id
       LEFT JOIN transaction_other_parties o ON o.transaction_id = t.id
      WHERE ${LINKABLE_SQL}`,
    [budgetId, wanted.map((w) => w.accountId), wanted.map((w) => w.amount), wanted.map((w) => w.date), TRANSFER_PAIR_DAYS],
  );
  return r.rows;
}
