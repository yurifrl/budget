/**
 * Budget store: payees. SQL only; every function takes a Queryable.
 */
import { payeeAnswerColumns, payeeAnswerOf, type PayeeAnswer, type PayeeAnswerColumns } from '@shared/domain/payees';

import type { Queryable } from '../../core/db';
import { RULE_CREATED_AT, allRulesSql, type RenameRuleRow } from './rename-rules';

/**
 * Find-or-create a payee by exact name (no trimming, no rename rules): the
 * system payees ("Starting Balance", "Reconciliation Adjustment", a deleted
 * account's plain payee).
 */
export async function findOrCreatePayeeByName(db: Queryable, budgetId: string, name: string): Promise<string> {
  const payeeResult = await db.query<{ id: string }>(
    `INSERT INTO payees (budget_id, name)
         VALUES ($1, $2)
         ON CONFLICT (budget_id, name) DO UPDATE SET name = $2
         RETURNING id`,
    [budgetId, name],
  );
  return payeeResult.rows[0]!.id;
}

/** Re-point live transactions from one payee to another. */
export async function repointLiveTransactionsPayee(db: Queryable, fromPayeeId: string | null, toPayeeId: string): Promise<void> {
  await db.query('UPDATE transactions SET payee_id = $2 WHERE payee_id = $1 AND deleted = false', [fromPayeeId, toPayeeId]);
}

/**
 * Retire a transfer payee (drop its account link, soft-delete). Its name gets
 * a "(deleted <id>)" tail so a new account with the same name can have its own
 * "Transfer : <name>" payee (names are unique per budget, deleted rows included).
 */
export async function retireTransferPayee(db: Queryable, payeeId: string | null): Promise<void> {
  await db.query(
    `UPDATE payees SET transfer_account_id = NULL, deleted = true, name = name || ' (deleted ' || left(id::text, 8) || ')'
      WHERE id = $1 AND deleted = false`,
    [payeeId],
  );
}

// The newest active consolidation wins. A rule-only consolidation (e.g. a
// partial split) has no retired payee, so its origin lives on the payee.
export const CONSOLIDATED_SOURCE = `coalesce((
  select pm.source from public.payee_merges pm
   where pm.budget_id=p.budget_id and pm.target_id=p.id and pm.reverted_at is null
   order by pm.created_at desc, pm.id desc limit 1
),p.group_source)`;

// The payee's renaming rules: every rule for `rename_rules`, and its first
// "is" / "contains" rule for the two single-rule fields the released clients read.
const ruleStats = `
  left join lateral (
    select r.match_type, r.condition from ${allRulesSql('p.budget_id', 'p.id')} r
    where r.match_type in ('is', 'contains')
    order by r.created_at, r.seq nulls last, r.id limit 1
  ) first_rule on true
  left join lateral (
    select json_agg(json_build_object('id', r.id, 'payee_id', r.payee_id, 'match_type', r.match_type,
                                      'weight', r.weight, 'condition', r.condition, 'created_at', ${RULE_CREATED_AT})
                    order by r.created_at, r.seq nulls last, r.id) as rules
    from ${allRulesSql('p.budget_id', 'p.id')} r
  ) all_rules on true
`;

// Transaction counts + last-used date per payee, one scan over live txns.
const listStats = `
  left join lateral (
    select count(*)::int as txn_count, max(date) as last_used_date
    from transactions t
    where t.payee_id = p.id and t.deleted = false
  ) s on true
`;

// Inferred default category (syscd-app-7pa): strict majority of the payee's
// last 3 categorized live transactions; null when the last 3 disagree or
// none are categorized. Computed in the same pass — no per-payee queries.
const inferredStats = `
  left join lateral (
    select m.category_id as inferred_category_id
    from (
      select r.category_id, count(*) as n, r.total
      from (
        select category_id, count(*) over () as total
        from (
          select t.category_id
          from transactions t
          where t.payee_id = p.id and t.deleted = false and t.category_id is not null
          order by t.date desc, t.id desc
          limit 3
        ) last3
      ) r
      group by r.category_id, r.total
    ) m
    where m.n * 2 > m.total
    limit 1
  ) inf on true
  left join categories ic on ic.id = inf.inferred_category_id
`;

/**
 * Live payees with usage stats and the inferred category; `hidden` filters.
 * Account transfer payees ("Transfer : <account>") are listed only when
 * `includeTransfers` is set, each carrying its account's current name.
 *
 * Each row carries its standing answer (budget-oe8f), read from its columns by
 * `payeeAnswerOf`.
 */
export async function listPayees(db: Queryable, budgetId: string, hidden: string | undefined, includeTransfers = false) {
  // `hidden` filter: absent = all live payees (with flag), 'false' = pickers
  // (visible only), 'true' = hidden only.
  const hiddenClause = hidden === 'true' ? 'AND p.hidden = true' : hidden === 'false' ? 'AND p.hidden = false' : '';
  const transferClause = includeTransfers ? '' : 'AND p.transfer_account_id IS NULL';
  const result = await db.query<PayeeAnswerColumns & { id: string; name: string; consolidated_source: 'user' | 'jev' | null; rename_rules: RenameRuleRow[] }>(
    `SELECT p.id, p.name, p.transfer_account_id, p.deleted, p.hidden,
              p.default_category_id, p.transfer_rule, p.transfer_rule_account_id,
              ${CONSOLIDATED_SOURCE} as consolidated_source,
              first_rule.match_type AS rename_match_type, first_rule.condition AS rename_condition,
              coalesce(all_rules.rules, '[]'::json) AS rename_rules,
              ta.name AS transfer_account_name,
              coalesce(s.txn_count, 0) as transaction_count, s.last_used_date,
              inf.inferred_category_id, ic.name as inferred_category_name
       FROM payees p
       LEFT JOIN accounts ta ON ta.id = p.transfer_account_id AND ta.budget_id = p.budget_id AND ta.deleted = false
       ${ruleStats} ${listStats} ${inferredStats}
       WHERE p.budget_id = $1 AND p.deleted = false ${transferClause} ${hiddenClause}
       ORDER BY p.name`,
    [budgetId],
  );
  return result.rows.map(({ default_category_id, transfer_rule, transfer_rule_account_id, ...row }) => ({
    ...row,
    answer: payeeAnswerOf({ default_category_id, transfer_rule, transfer_rule_account_id }),
  }));
}

/** Live payee of the budget? */
export async function livePayeeExists(db: Queryable, budgetId: string, id: string): Promise<boolean> {
  const result = await db.query('SELECT 1 FROM payees WHERE id = $1 AND budget_id = $2 AND deleted = false', [id, budgetId]);
  return result.rowCount !== 0;
}

/** Create-or-find by name, with the payee's standing answer (budget-oe8f). */
export async function insertPayee(db: Queryable, p: { budgetId: string; name: string; hidden: boolean }) {
  const result = await db.query(
    `INSERT INTO payees (budget_id, name, hidden)
       VALUES ($1, $2, $3)
       ON CONFLICT (budget_id, name) DO UPDATE SET name = $2
       RETURNING id, name, transfer_account_id, deleted, hidden`,
    [p.budgetId, p.name, p.hidden],
  );
  return result.rows[0];
}

/** One page of a payee's live transactions plus the total count. */
export async function payeeTransactionsPage(db: Queryable, id: string, budgetId: string, limit: number, offset: number) {
  const where = 'WHERE t.payee_id = $1 AND t.budget_id = $2 AND t.deleted = false';
  const [rows, totals] = await Promise.all([
    db.query(
      `SELECT t.id, t.date::text as date, t.amount, t.memo, t.cleared::text as cleared,
                t.account_id, a.name as account_name,
                t.category_id, cat.name as category_name,
                t.payee_id
         FROM transactions t
         JOIN accounts a ON a.id = t.account_id
         LEFT JOIN categories cat ON cat.id = t.category_id
         ${where}
         ORDER BY t.date DESC, t.id DESC
         LIMIT $3 OFFSET $4`,
      [id, budgetId, limit, offset],
    ),
    db.query<{ total: number }>(`SELECT count(*)::int as total FROM transactions t ${where}`, [id, budgetId]),
  ]);
  return { rows: rows.rows, total: totals.rows[0]?.total ?? 0 };
}

export interface PayeeNameHolder {
  name: string;
  deleted: boolean;
  transfer: boolean;
}

/** Another payee holding `name` (case-insensitive among live ones, exact among all); live first. */
export async function findPayeeNameClash(db: Queryable, budgetId: string, id: string, name: string) {
  const clash = await db.query<PayeeNameHolder>(
    `SELECT name, deleted, transfer_account_id IS NOT NULL AS transfer FROM payees
       WHERE budget_id = $1 AND id <> $2 AND ((deleted = false AND lower(name) = lower($3)) OR name = $3)
       ORDER BY deleted, name = $3 DESC LIMIT 1`,
    [budgetId, id, name],
  );
  return clash.rows[0];
}

/** The payee holding exactly `name` (after a unique violation). */
export async function findPayeeByExactName(db: Queryable, budgetId: string, name: string) {
  const taken = await db.query<PayeeNameHolder>(
    `SELECT name, deleted, transfer_account_id IS NOT NULL AS transfer
           FROM payees WHERE budget_id = $1 AND name = $2`,
    [budgetId, name],
  );
  return taken.rows[0];
}

/** Rename a live payee; false when none matched. Unique violations propagate. */
export async function renamePayee(db: Queryable, id: string, budgetId: string, name: string): Promise<boolean> {
  const result = await db.query('UPDATE payees SET name = $1 WHERE id = $2 AND budget_id = $3 AND deleted = false', [
    name,
    id,
    budgetId,
  ]);
  return result.rowCount !== 0;
}

export async function setPayeeHidden(db: Queryable, id: string, budgetId: string, hidden: boolean): Promise<boolean> {
  const result = await db.query('UPDATE payees SET hidden = $1 WHERE id = $2 AND budget_id = $3 AND deleted = false', [
    hidden,
    id,
    budgetId,
  ]);
  return result.rowCount !== 0;
}

/** A live payee's answer columns, locked for the length of the transaction. */
export async function lockPayeeAnswer(
  db: Queryable,
  id: string,
  budgetId: string,
): Promise<(PayeeAnswerColumns & { transfer_account_id: string | null; group_source: string | null }) | undefined> {
  const r = await db.query<PayeeAnswerColumns & { transfer_account_id: string | null; group_source: string | null }>(
    `SELECT default_category_id, transfer_rule, transfer_rule_account_id, transfer_account_id, group_source
       FROM payees WHERE id = $1 AND budget_id = $2 AND deleted = false
       FOR UPDATE`,
    [id, budgetId],
  );
  return r.rows[0];
}

/**
 * Write a payee's standing answer: the three columns move together, always from
 * {@link payeeAnswerColumns}, so there is no state where one says "category" and
 * another says "transfer".
 */
export async function writePayeeAnswer(db: Queryable, id: string, budgetId: string, answer: PayeeAnswer | null): Promise<void> {
  const f = payeeAnswerColumns(answer);
  await db.query(
    `UPDATE payees SET default_category_id = $1, transfer_rule = $2, transfer_rule_account_id = $3
      WHERE id = $4 AND budget_id = $5`,
    [f.default_category_id, f.transfer_rule, f.transfer_rule_account_id, id, budgetId],
  );
}

export async function softDeletePayee(db: Queryable, id: string, budgetId: string): Promise<boolean> {
  const result = await db.query('UPDATE payees SET deleted = true WHERE id = $1 AND budget_id = $2 AND deleted = false', [
    id,
    budgetId,
  ]);
  return result.rowCount !== 0;
}

/** The standing answer of a live payee of the budget; `undefined` when there is no such payee. */
export async function getPayeeAnswer(db: Queryable, id: string, budgetId: string): Promise<PayeeAnswer | null | undefined> {
  const r = await db.query<PayeeAnswerColumns>(
    `SELECT default_category_id, transfer_rule, transfer_rule_account_id
       FROM payees WHERE id = $1 AND budget_id = $2 AND deleted = false`,
    [id, budgetId],
  );
  const cols = r.rows[0];
  return cols === undefined ? undefined : payeeAnswerOf(cols);
}

/** Standing answers for many live payees of one budget; missing/deleted ids are absent. */
export async function listPayeeAnswers(
  db: Queryable,
  budgetId: string,
  ids: readonly string[],
): Promise<Map<string, PayeeAnswer | null>> {
  if (ids.length === 0) return new Map();
  const r = await db.query<PayeeAnswerColumns & { id: string }>(
    `SELECT id, default_category_id, transfer_rule, transfer_rule_account_id
       FROM payees WHERE id = ANY($1::text[]) AND budget_id = $2 AND deleted = false`,
    [ids, budgetId],
  );
  return new Map(r.rows.map(({ id, ...cols }) => [id, payeeAnswerOf(cols)]));
}

/** Only explicit register writes teach a default. PostgreSQL rechecks the guard after a concurrent update. */
export async function learnCategory(db: Queryable, budgetId: string, transactionId: string, categoryId: string) {
  await db.query(
    `UPDATE payees p SET default_category_id = t.category_id
       FROM transactions t JOIN categories c ON c.id = t.category_id AND c.budget_id = t.budget_id
      WHERE t.id = $2 AND t.budget_id = $1 AND t.category_id = $3 AND t.amount <= 0 AND NOT t.deleted AND NOT t.upcoming
        AND p.id = t.payee_id AND p.budget_id = t.budget_id AND NOT p.deleted AND p.default_category_id IS NULL
        AND p.transfer_rule IS NULL AND p.transfer_account_id IS NULL AND NOT c.deleted AND NOT c.internal
        AND t.transfer_account_id IS NULL AND t.transfer_transaction_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM subtransactions s WHERE s.transaction_id = t.id AND NOT s.deleted)`,
    [budgetId, transactionId, categoryId],
  );
}

/** One lookup for the file's ordinary payees. The unique name includes hidden and retired payees. */
export async function payeeIdsByName(db: Queryable, budgetId: string, names: string[]): Promise<Map<string, string>> {
  if (!names.length) return new Map();
  const result = await db.query<{ name: string; id: string }>(
    'SELECT name, id FROM payees WHERE budget_id = $1 AND name = ANY($2::text[])',
    [budgetId, names],
  );
  return new Map(result.rows.map(({ name, id }) => [name, id]));
}
