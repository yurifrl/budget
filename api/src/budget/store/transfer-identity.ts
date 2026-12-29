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

/**
 * Every row with an other party next to every row of another account with exactly the opposite amount within the window.
 * Both are rows a person could link: live, on budget, in open accounts, not split, not a transfer yet, and never answered "not
 * a transfer" (here or on Jev's suggestion). A category does not matter: a past row that has one is looked at too.
 */
export async function listOppositePairs(db: Queryable, budgetId: string): Promise<OppositePairSql[]> {
  const r = await db.query<OppositePairSql>(
    `WITH free AS MATERIALIZED (
       SELECT t.id, t.account_id, t.amount, t.date
         FROM transactions t JOIN accounts a ON a.id = t.account_id
        WHERE t.budget_id = $1 AND NOT t.deleted AND NOT t.upcoming AND t.amount <> 0
          AND t.transfer_account_id IS NULL AND t.transfer_transaction_id IS NULL
          AND NOT a.deleted AND NOT a.closed AND a.on_budget
          AND NOT (t.amount < 0 AND ${ACCOUNT_KIND_SQL} = 'card')
          AND NOT EXISTS (SELECT 1 FROM transfer_marks m WHERE m.transaction_id = t.id AND m.state = 'dismissed')
          AND NOT EXISTS (SELECT 1 FROM categorize_transfer_refusals f WHERE f.transaction_id = t.id AND f.budget_id = t.budget_id)
          AND NOT EXISTS (SELECT 1 FROM subtransactions s WHERE s.transaction_id = t.id AND NOT s.deleted)
     ), named AS MATERIALIZED (
       SELECT free.* FROM free JOIN transaction_other_parties o ON o.transaction_id = free.id
        WHERE o.budget_id = $1 AND COALESCE(o.document, o.bank_code, o.ispb, o.branch, o.account_number) IS NOT NULL
     )
     SELECT n.id, n.account_id, n.amount::text AS amount, n.date::text AS date,
            f.id AS other_id, f.account_id AS other_account_id, f.date::text AS other_date
       FROM named n JOIN free f ON f.amount = -n.amount AND f.account_id <> n.account_id AND abs(f.date - n.date) <= $2::int
      ORDER BY n.id, f.id`,
    [budgetId, TRANSFER_PAIR_DAYS],
  );
  return r.rows;
}
