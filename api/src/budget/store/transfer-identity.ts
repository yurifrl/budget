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
}

/** The live accounts of the budget with an identity: also closed and off-budget ones, which an other party may be too. */
export async function listIdentityAccounts(db: Queryable, budgetId: string): Promise<IdentityAccountSql[]> {
  const r = await db.query<IdentityAccountSql>(
    `SELECT a.id, a.name, ${ACCOUNT_KIND_SQL} AS kind, ${IDENTITY_COLUMNS('i')}
       FROM accounts a JOIN account_identities i ON i.account_id = a.id
      WHERE a.budget_id = $1 AND NOT a.deleted
        AND COALESCE(i.document, i.bank_code, i.ispb, i.branch, i.account_number) IS NOT NULL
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

export interface OppositePairSql {
  id: string;
  account_id: string;
  amount: string;
  date: string;
  other_id: string;
  other_account_id: string;
  other_date: string;
}

/** A row a person could link: live, not a transfer yet, in an open on-budget account, and not money out of a card. */
const linkableSql = (t: string, a: string) => `NOT ${t}.deleted AND NOT ${t}.upcoming AND ${t}.amount <> 0
          AND ${t}.transfer_account_id IS NULL AND ${t}.transfer_transaction_id IS NULL
          AND NOT ${a}.deleted AND NOT ${a}.closed AND ${a}.on_budget AND NOT (${t}.amount < 0 AND ${a}.kind = 'card')`;

/** Never answered "not a transfer" (here or on Jev's suggestion), and not split. */
const undecidedSql = (id: string) => `NOT EXISTS (SELECT 1 FROM transfer_marks m WHERE m.transaction_id = ${id} AND m.state = 'dismissed')
        AND NOT EXISTS (SELECT 1 FROM categorize_transfer_refusals r WHERE r.transaction_id = ${id} AND r.budget_id = $1)
        AND NOT EXISTS (SELECT 1 FROM subtransactions s WHERE s.transaction_id = ${id} AND NOT s.deleted)`;

/**
 * Every row whose other party may be an account of the budget, next to every row of another account with exactly the opposite
 * amount within the window. Both are rows a person could link. A category does not matter: a past row that has one is looked
 * at too.
 *
 * This is part of every read of the register, so it starts from the few rows that can match. `named` drops an other party no
 * account can fit: its document is another one than each account's, or a document is missing and so is a branch or number
 * (see `compareIdentity`, which decides). The answers and splits are looked up only for the pairs found.
 */
export async function listOppositePairs(db: Queryable, budgetId: string): Promise<OppositePairSql[]> {
  const r = await db.query<OppositePairSql>(
    `WITH account AS MATERIALIZED (
       SELECT a.id, a.deleted, a.closed, a.on_budget, ${ACCOUNT_KIND_SQL} AS kind FROM accounts a WHERE a.budget_id = $1
     ), named AS MATERIALIZED (
       SELECT t.id, t.account_id, t.amount, t.date
         FROM transaction_other_parties o JOIN transactions t ON t.id = o.transaction_id JOIN account a ON a.id = t.account_id
        WHERE o.budget_id = $1 AND t.budget_id = $1 AND ${linkableSql('t', 'a')}
          AND EXISTS (SELECT 1 FROM account_identities i
                       WHERE i.budget_id = $1 AND i.account_id <> t.account_id
                         AND CASE WHEN o.document IS NULL OR i.document IS NULL
                                  THEN num_nulls(o.branch, o.account_number, i.branch, i.account_number) = 0
                                  ELSE o.document_type = i.document_type
                                       AND (o.document = i.document OR strpos(o.document || i.document, '*') > 0) END)
     ), pair AS MATERIALIZED (
       SELECT n.id, n.account_id, n.amount, n.date, t.id AS other_id, t.account_id AS other_account_id, t.date AS other_date
         FROM named n
         JOIN transactions t ON t.budget_id = $1 AND t.amount = -n.amount AND t.account_id <> n.account_id AND abs(t.date - n.date) <= $2::int
         JOIN account a ON a.id = t.account_id
        WHERE ${linkableSql('t', 'a')}
     )
     SELECT p.id, p.account_id, p.amount::text AS amount, p.date::text AS date, p.other_id, p.other_account_id, p.other_date::text AS other_date
       FROM pair p
      WHERE ${undecidedSql('p.id')}
        AND ${undecidedSql('p.other_id')}
      ORDER BY p.id, p.other_id`,
    [budgetId, TRANSFER_PAIR_DAYS],
  );
  return r.rows;
}
