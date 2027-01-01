/**
 * Budget store: merging one or several payees into a kept one (budget-haib).
 * SQL only; every function takes a Queryable and every statement is scoped by
 * budget_id. The rules live in ../domain/payee-merge.ts.
 */
import type { PayeeAnswer, PayeeAnswerColumns } from '@shared/domain/payees';
import type { Queryable } from '../../core/db';
import type { PayeeNameHolder } from './payees';
import { setRowPayees } from './rename-apply';

/** A name can survive a consolidation with a different set of payments.
 * Keep unrelated suggestions and discard answers based on the old identities. */
export async function discardPayeeHints(db: Queryable, budgetId: string, names: string[]) {
  await db.query(
    'update payee_review set categories=categories-$2::text[] where budget_id=$1 and categories ?| $2::text[]',
    [budgetId, names],
  );
}

/** Jev's category suggestions as stored, by payee name. */
export type PayeeHints = Record<string, unknown>;

export async function readPayeeHints(db: Queryable, budgetId: string): Promise<PayeeHints> {
  const { rows } = await db.query<{ categories: PayeeHints }>('select categories from payee_review where budget_id=$1', [budgetId]);
  return rows[0]?.categories ?? {};
}

/** Set the suggestion of each name; null takes it away. */
export async function writePayeeHints(db: Queryable, budgetId: string, hints: PayeeHints) {
  const kept = Object.fromEntries(Object.entries(hints).filter(([, hint]) => hint !== null));
  await db.query(
    'update payee_review set categories=(categories-$2::text[]) || $3::jsonb where budget_id=$1',
    [budgetId, Object.keys(hints), JSON.stringify(kept)],
  );
}

/** Every table whose rows carry a `payee_id` a merge re-points, besides payments themselves and the special cases. */
export const RELATED_PAYEE_TABLES = [
  'subtransactions',
  'scheduled_transactions',
  'scheduled_subtransactions',
  'txn_repeat_rules',
  'payee_locations',
  'transfer_assignments',
] as const;
export type RelatedPayeeTable = (typeof RELATED_PAYEE_TABLES)[number];

/** The row a merge loads and locks: live or tombstoned. */
export interface MergePayeeRow extends PayeeAnswerColumns {
  id: string;
  name: string;
  hidden: boolean;
  deleted: boolean;
  transfer_account_id: string | null;
}

export interface MergeTransactionRow {
  id: string;
  payee_id: string;
  deleted: boolean;
}

export interface MergeRuleRow {
  id: string;
  payee_id: string;
  match_type: string;
  condition: string;
}

export interface MergeRelatedRow {
  table_name: string;
  row_id: string;
  source_payee_id: string;
}

export interface MergeSourceSnapshot {
  id: string;
  name: string;
  hidden: boolean;
  transaction_count: number;
}

/** The source shape contracts expose: the hidden flag is kept only in the merge record for undo. */
export type PublicMergeSource = Pick<MergeSourceSnapshot, 'id' | 'name' | 'transaction_count'>;

export function publicMergeSources(sources: readonly MergeSourceSnapshot[]): PublicMergeSource[] {
  return sources.map((s) => ({ id: s.id, name: s.name, transaction_count: s.transaction_count }));
}

export interface MergeLedgerRow {
  rule_id: string;
  action: 'created' | 'moved';
  source_payee_id: string | null;
  match_type: string;
  condition: string;
}

export interface StoredMerge {
  id: string;
  budget_id: string;
  target_id: string;
  target_name_before: string;
  target_name_after: string;
  target_answer_before: PayeeAnswer | null;
  target_answer_after: PayeeAnswer | null;
  sources: MergeSourceSnapshot[];
  merged_transactions: number;
  merged_deleted_transactions: number;
  answer_outcome: string;
  answer_conflict: boolean;
  rules_created: number;
  rules_moved: number;
  rule_conditions: string[];
  reverted_at: string | null;
}

export interface MergeHistoryRow {
  merge_id: string;
  created_at: string;
  target_id: string;
  target_name: string;
  sources: PublicMergeSource[];
  merged_transactions: number;
}

export async function newShortId(db: Queryable): Promise<string> {
  const r = await db.query<{ id: string }>('SELECT public.gen_short_id() AS id');
  return r.rows[0]!.id;
}

/** Every selected payee of the budget (live or deleted), locked; deleted rows are returned so retries can find the merge. */
export async function lockPayeesForMerge(db: Queryable, budgetId: string, ids: readonly string[]): Promise<MergePayeeRow[]> {
  const r = await db.query<MergePayeeRow>(
    `SELECT id, name, hidden, deleted, transfer_account_id,
            default_category_id, transfer_rule, transfer_rule_account_id
       FROM payees WHERE budget_id = $1 AND id = ANY($2::text[]) ORDER BY id FOR UPDATE`,
    [budgetId, ids],
  );
  return r.rows;
}

/** Live, non-deleted transaction count per payee (same count the Manage Payees list shows). */
export async function liveTransactionCounts(db: Queryable, budgetId: string, payeeIds: readonly string[]): Promise<Map<string, number>> {
  if (payeeIds.length === 0) return new Map();
  const r = await db.query<{ payee_id: string; count: number }>(
    `SELECT payee_id, count(*)::int AS count FROM transactions
      WHERE budget_id = $1 AND payee_id = ANY($2::text[]) AND deleted = false
      GROUP BY payee_id`,
    [budgetId, payeeIds],
  );
  return new Map(r.rows.map((row) => [row.payee_id, row.count]));
}

/** Another payee (not in `excludeIds`) holding `name`, case-insensitive among live ones, exact among all. */
export async function findNameClash(
  db: Queryable,
  budgetId: string,
  name: string,
  excludeIds: readonly string[],
): Promise<PayeeNameHolder | undefined> {
  const r = await db.query<PayeeNameHolder>(
    `SELECT name, deleted, transfer_account_id IS NOT NULL AS transfer FROM payees
      WHERE budget_id = $1 AND NOT (id = ANY($2::text[]))
        AND ((deleted = false AND lower(name) = lower($3)) OR name = $3)
      ORDER BY deleted, name = $3 DESC LIMIT 1`,
    [budgetId, excludeIds, name],
  );
  return r.rows[0];
}

export async function renamePayeeForMerge(db: Queryable, budgetId: string, id: string, name: string): Promise<void> {
  await db.query('UPDATE payees SET name = $1 WHERE id = $2 AND budget_id = $3', [name, id, budgetId]);
}

/** Starts the name of a merged payee; the id of the merge follows. No person can type it. */
const TOMBSTONE_PREFIX = '\u001fmerged:';

/** Soft-delete a merged payee under a unique tombstone name so its old name is free. */
export async function tombstonePayee(db: Queryable, budgetId: string, id: string, mergeId: string): Promise<void> {
  await db.query('UPDATE payees SET deleted = true, name = $1 WHERE id = $2 AND budget_id = $3', [`${TOMBSTONE_PREFIX}${mergeId}:${id}`, id, budgetId]);
}

/** Free the name of a payee a step created, once its undo left nothing on it. Used since then, it stays. */
export async function removeUnusedPayee(db: Queryable, budgetId: string, id: string): Promise<void> {
  const used = ['transactions', 'payee_renaming_rules', ...RELATED_PAYEE_TABLES]
    .map((table) => `SELECT 1 FROM ${table} WHERE payee_id = $1`)
    .concat('SELECT 1 FROM payee_merges WHERE target_id = $1 AND reverted_at IS NULL')
    .join(' UNION ALL ');
  const r = await db.query(used + ' LIMIT 1', [id]);
  // Its own id stands where a merge id goes: no merge took it.
  if (!r.rowCount) await tombstonePayee(db, budgetId, id, id);
}

/**
 * CTEs (after WITH RECURSIVE; $1 is the budget) that follow merges from the id of a payee kept outside its rows, e.g. by a transfer
 * link. `merged`: each merged payee and the merge that took it, read from its name, so neither an undone merge nor a payee a person
 * deleted counts. `merge_steps`: every merge from payee `id` on (`source_id` into `target_id`). `kept`: where each ends.
 */
export const KEPT_PAYEES_CTES = `merged AS (
       SELECT p.id, m.id AS merge_id, m.target_id
         FROM payees p JOIN payee_merges m ON m.id = split_part(p.name, ':', 2) AND m.budget_id = p.budget_id
        WHERE p.budget_id = $1 AND p.deleted AND starts_with(p.name, '${TOMBSTONE_PREFIX}')
     ), merge_steps AS (
       SELECT id, id AS source_id, merge_id, target_id FROM merged
       UNION
       SELECT s.id, m.id, m.merge_id, m.target_id FROM merge_steps s JOIN merged m ON m.id = s.target_id
     ), kept AS (
       SELECT id, target_id FROM merge_steps WHERE target_id NOT IN (SELECT id FROM merged)
     )`;

/** The payee that stands for this one now: itself, or the one kept by the merges since. */
export async function keptPayeeId(db: Queryable, budgetId: string, payeeId: string): Promise<string> {
  const r = await db.query<{ target_id: string }>(`WITH RECURSIVE ${KEPT_PAYEES_CTES} SELECT target_id FROM kept WHERE id = $2`, [budgetId, payeeId]);
  return r.rows[0]?.target_id ?? payeeId;
}

/** The merges to put each of these rows through because it holds a merged payee, and the payee it ends on. */
export async function mergesOfRows(
  db: Queryable,
  budgetId: string,
  transactionIds: readonly string[],
): Promise<{ transaction_id: string; merge_id: string; source_payee_id: string; kept_id: string }[]> {
  const r = await db.query<{ transaction_id: string; merge_id: string; source_payee_id: string; kept_id: string }>(
    `WITH RECURSIVE ${KEPT_PAYEES_CTES}
     SELECT t.id AS transaction_id, s.merge_id, s.source_id AS source_payee_id, k.target_id AS kept_id
       FROM transactions t JOIN merge_steps s ON s.id = t.payee_id JOIN kept k ON k.id = t.payee_id
      WHERE t.budget_id = $1 AND t.id = ANY($2::text[])`,
    [budgetId, transactionIds],
  );
  return r.rows;
}

/** A row that sits on a merged payee, which nothing should leave it on (amount in milliunits). */
export interface RowOnMergedPayee {
  budget_id: string;
  /** Such rows in this budget, and how many of them are deleted; the list itself may be cut short. */
  budget_rows: number;
  budget_deleted_rows: number;
  transaction_id: string;
  date: string;
  amount: number;
  deleted: boolean;
  /** The payee's name before the merge, and the payee it was merged into (its name before its own merge, when it was merged too). */
  payee_before: string | null;
  merged_into: string | null;
  merged_into_deleted: boolean | null;
}

/**
 * Read only: the rows still on a payee that a merge deleted, at most `perBudget` of each budget, newest first. Taking a link back left
 * them there before budget-pamj; undoing the merge fixes them only while the kept payee exists, and moves back every other row it moved.
 */
export async function findRowsOnMergedPayees(db: Queryable, perBudget: number, budgetId?: string): Promise<RowOnMergedPayee[]> {
  const { rows } = await db.query<RowOnMergedPayee>(
    `WITH merged AS (
       SELECT p.id, p.budget_id, m.target_id, (SELECT s->>'name' FROM jsonb_array_elements(m.sources) s WHERE s->>'id' = p.id) AS name_before
         FROM payees p LEFT JOIN payee_merges m ON m.id = split_part(p.name, ':', 2) AND m.budget_id = p.budget_id
        WHERE p.deleted AND starts_with(p.name, '${TOMBSTONE_PREFIX}') AND ($1::text IS NULL OR p.budget_id = $1)
     ), found AS (
       SELECT t.budget_id, t.id, t.date, t.amount, t.deleted, m.target_id, m.name_before,
              count(*) OVER b AS budget_rows, count(*) FILTER (WHERE t.deleted) OVER b AS budget_deleted_rows,
              row_number() OVER (PARTITION BY t.budget_id ORDER BY t.date DESC, t.id) AS place
         FROM transactions t JOIN merged m ON m.id = t.payee_id AND m.budget_id = t.budget_id
       WINDOW b AS (PARTITION BY t.budget_id)
     )
     SELECT f.budget_id, f.budget_rows::int, f.budget_deleted_rows::int, f.id AS transaction_id, f.date::text AS date, f.amount, f.deleted,
            f.name_before AS payee_before, CASE WHEN again.id IS NULL THEN k.name ELSE again.name_before END AS merged_into, k.deleted AS merged_into_deleted
       FROM found f
       LEFT JOIN payees k ON k.id = f.target_id AND k.budget_id = f.budget_id
       LEFT JOIN merged again ON again.id = k.id
      WHERE f.place <= $2
      ORDER BY f.budget_id, f.place`,
    [budgetId ?? null, perBudget],
  );
  return rows;
}

/** Rules of the source payees, locked so moving them cannot race an edit. */
export async function lockRulesOfPayees(db: Queryable, budgetId: string, payeeIds: readonly string[]): Promise<MergeRuleRow[]> {
  if (payeeIds.length === 0) return [];
  const r = await db.query<MergeRuleRow>(
    `SELECT id, payee_id, match_type, condition FROM payee_renaming_rules
      WHERE budget_id = $1 AND payee_id = ANY($2::text[])
      ORDER BY created_at, seq, id FOR UPDATE`,
    [budgetId, payeeIds],
  );
  return r.rows;
}

/** A rule of the budget with this match type and condition (case-insensitive for text), locked. */
export async function findRuleByMatch(db: Queryable, budgetId: string, matchType: string, condition: string): Promise<MergeRuleRow | undefined> {
  const r = await db.query<MergeRuleRow>(
    `SELECT id, payee_id, match_type, condition FROM payee_renaming_rules
      WHERE budget_id = $1 AND match_type = $2 AND lower(condition) = lower($3)
      ORDER BY created_at, seq, id LIMIT 1 FOR UPDATE`,
    [budgetId, matchType, condition],
  );
  return r.rows[0];
}

export async function insertIsRule(db: Queryable, budgetId: string, payeeId: string, condition: string): Promise<MergeRuleRow> {
  const r = await db.query<MergeRuleRow>(
    `INSERT INTO payee_renaming_rules (budget_id, payee_id, match_type, condition)
     VALUES ($1, $2, 'is', $3) RETURNING id, payee_id, match_type, condition`,
    [budgetId, payeeId, condition],
  );
  return r.rows[0]!;
}

export async function moveRuleToPayee(db: Queryable, budgetId: string, ruleId: string, toPayeeId: string): Promise<boolean> {
  const r = await db.query('UPDATE payee_renaming_rules SET payee_id = $3 WHERE budget_id = $1 AND id = $2', [budgetId, ruleId, toPayeeId]);
  return (r.rowCount ?? 0) > 0;
}

/** Every transaction of the source payees (live and deleted), locked. */
export async function lockTransactionsOfPayees(db: Queryable, budgetId: string, sourceIds: readonly string[]): Promise<MergeTransactionRow[]> {
  if (sourceIds.length === 0) return [];
  const r = await db.query<MergeTransactionRow>(
    `SELECT id, payee_id, deleted FROM transactions
      WHERE budget_id = $1 AND payee_id = ANY($2::text[]) ORDER BY id FOR UPDATE`,
    [budgetId, sourceIds],
  );
  return r.rows;
}

/** Re-point the live transactions to `targetId`, keeping synced rows' shadows in step (the one `setRowPayees`). */
export async function moveLiveTransactions(
  db: Queryable,
  budgetId: string,
  rows: readonly MergeTransactionRow[],
  targetId: string,
): Promise<number> {
  return setRowPayees(
    db,
    budgetId,
    rows.filter((row) => !row.deleted).map((row) => ({ id: row.id, payeeId: targetId })),
  );
}

export async function moveDeletedTransactions(
  db: Queryable,
  budgetId: string,
  ids: readonly string[],
  targetId: string,
): Promise<number> {
  if (ids.length === 0) return 0;
  return setRowPayees(
    db,
    budgetId,
    ids.map((id) => ({ id, payeeId: targetId })),
    true,
  );
}

/** Re-point every row of one related table from the sources to the target; returns what moved (for undo). */
export async function moveRelatedRows(
  db: Queryable,
  budgetId: string,
  table: RelatedPayeeTable,
  sourceIds: readonly string[],
  targetId: string,
): Promise<{ row_id: string; source_payee_id: string }[]> {
  if (sourceIds.length === 0) return [];
  const r = await db.query<{ row_id: string; source_payee_id: string }>(
    `UPDATE public.${table} t SET payee_id = $3
       FROM public.${table} old
      WHERE old.id = t.id AND old.budget_id = $1 AND old.payee_id = ANY($2::text[]) AND t.budget_id = $1
     RETURNING t.id AS row_id, old.payee_id AS source_payee_id`,
    [budgetId, sourceIds, targetId],
  );
  return r.rows;
}

/** Move transfer-payee former names to the target where the target does not already hold the same name. */
export async function moveFormerNames(
  db: Queryable,
  budgetId: string,
  sourceIds: readonly string[],
  targetId: string,
): Promise<{ row_id: string; source_payee_id: string }[]> {
  if (sourceIds.length === 0) return [];
  const r = await db.query<{ row_id: string; source_payee_id: string }>(
    `UPDATE transfer_payee_former_names f SET payee_id = $3
       FROM transfer_payee_former_names old
      WHERE old.payee_id = f.payee_id AND old.name = f.name AND old.budget_id = $1
        AND old.payee_id = ANY($2::text[]) AND f.budget_id = $1
        AND NOT EXISTS (
          SELECT 1 FROM transfer_payee_former_names x
           WHERE x.budget_id = $1 AND x.payee_id = $3 AND x.name = old.name
        )
     RETURNING f.name AS row_id, old.payee_id AS source_payee_id`,
    [budgetId, sourceIds, targetId],
  );
  await db.query(
    `DELETE FROM transfer_payee_former_names f
      WHERE f.budget_id = $1 AND f.payee_id = ANY($2::text[])
        AND EXISTS (SELECT 1 FROM transfer_payee_former_names x WHERE x.budget_id = $1 AND x.payee_id = $3 AND x.name = f.name)`,
    [budgetId, sourceIds, targetId],
  );
  return r.rows;
}

export interface InsertMergeRecord {
  source: 'user' | 'jev';
  id: string;
  budgetId: string;
  targetId: string;
  targetNameBefore: string;
  targetNameAfter: string;
  targetAnswerBefore: PayeeAnswer | null;
  targetAnswerAfter: PayeeAnswer | null;
  sources: MergeSourceSnapshot[];
  mergedTransactions: number;
  mergedDeletedTransactions: number;
  answerOutcome: 'kept' | 'adopted' | 'none' | 'conflict';
  answerConflict: boolean;
  rulesCreated: number;
  rulesMoved: number;
  ruleConditions: string[];
}

export async function insertMergeRecord(db: Queryable, rec: InsertMergeRecord): Promise<void> {
  await db.query(
    `INSERT INTO payee_merges (
       id, budget_id, target_id, target_name_before, target_name_after,
       target_answer_before, target_answer_after, sources,
       merged_transactions, merged_deleted_transactions, answer_outcome, answer_conflict,
       rules_created, rules_moved, rule_conditions, source
     ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8::jsonb, $9, $10, $11, $12, $13, $14, $15::jsonb, $16)`,
    [
      rec.id,
      rec.budgetId,
      rec.targetId,
      rec.targetNameBefore,
      rec.targetNameAfter,
      rec.targetAnswerBefore === null ? null : JSON.stringify(rec.targetAnswerBefore),
      rec.targetAnswerAfter === null ? null : JSON.stringify(rec.targetAnswerAfter),
      JSON.stringify(rec.sources),
      rec.mergedTransactions,
      rec.mergedDeletedTransactions,
      rec.answerOutcome,
      rec.answerConflict,
      rec.rulesCreated,
      rec.rulesMoved,
      JSON.stringify(rec.ruleConditions),
      rec.source,
    ],
  );
}

export async function insertMergeTransactionLedger(
  db: Queryable,
  mergeId: string,
  budgetId: string,
  rows: readonly { transaction_id: string; source_payee_id: string }[],
): Promise<void> {
  if (rows.length === 0) return;
  await db.query(
    `INSERT INTO payee_merge_transactions (merge_id, transaction_id, budget_id, source_payee_id)
     SELECT $1, v.id, $2, v.source_payee_id
       FROM unnest($3::text[], $4::text[]) AS v(id, source_payee_id)
     ON CONFLICT DO NOTHING`,
    [mergeId, budgetId, rows.map((r) => r.transaction_id), rows.map((r) => r.source_payee_id)],
  );
}

export async function insertMergeRowLedger(
  db: Queryable,
  mergeId: string,
  budgetId: string,
  rows: readonly MergeRelatedRow[],
): Promise<void> {
  if (rows.length === 0) return;
  await db.query(
    `INSERT INTO payee_merge_rows (merge_id, budget_id, table_name, row_id, source_payee_id)
     SELECT $1, $2, v.table_name, v.row_id, v.source_payee_id
       FROM unnest($3::text[], $4::text[], $5::text[]) AS v(table_name, row_id, source_payee_id)`,
    [mergeId, budgetId, rows.map((r) => r.table_name), rows.map((r) => r.row_id), rows.map((r) => r.source_payee_id)],
  );
}

export async function insertMergeRuleLedger(
  db: Queryable,
  mergeId: string,
  budgetId: string,
  rows: readonly MergeLedgerRow[],
): Promise<void> {
  if (rows.length === 0) return;
  await db.query(
    `INSERT INTO payee_merge_rules (merge_id, budget_id, rule_id, action, source_payee_id, match_type, condition)
     SELECT $1, $2, v.rule_id, v.action, v.source_payee_id, v.match_type, v.condition
       FROM unnest($3::text[], $4::text[], $5::text[], $6::text[], $7::text[])
         AS v(rule_id, action, source_payee_id, match_type, condition)`,
    [
      mergeId,
      budgetId,
      rows.map((r) => r.rule_id),
      rows.map((r) => r.action),
      rows.map((r) => r.source_payee_id),
      rows.map((r) => r.match_type),
      rows.map((r) => r.condition),
    ],
  );
}

function mergeFromRow(row: Record<string, unknown>): StoredMerge {
  return {
    id: row.id as string,
    budget_id: row.budget_id as string,
    target_id: row.target_id as string,
    target_name_before: row.target_name_before as string,
    target_name_after: row.target_name_after as string,
    target_answer_before: (row.target_answer_before as PayeeAnswer | null) ?? null,
    target_answer_after: (row.target_answer_after as PayeeAnswer | null) ?? null,
    sources: (row.sources as MergeSourceSnapshot[]) ?? [],
    merged_transactions: row.merged_transactions as number,
    merged_deleted_transactions: row.merged_deleted_transactions as number,
    answer_outcome: row.answer_outcome as string,
    answer_conflict: row.answer_conflict as boolean,
    rules_created: row.rules_created as number,
    rules_moved: row.rules_moved as number,
    rule_conditions: (row.rule_conditions as string[]) ?? [],
    reverted_at: row.reverted_at ? String(row.reverted_at) : null,
  };
}

/** Recent non-reverted merges into one target: a retried request finds the merge it already did. */
export async function recentMergesForTarget(db: Queryable, budgetId: string, targetId: string): Promise<StoredMerge[]> {
  const r = await db.query(
    `SELECT * FROM payee_merges
      WHERE budget_id = $1 AND target_id = $2 AND reverted_at IS NULL
      ORDER BY created_at DESC, id DESC LIMIT 10`,
    [budgetId, targetId],
  );
  return r.rows.map((row) => mergeFromRow(row as Record<string, unknown>));
}

export async function mergeHistory(db: Queryable, budgetId: string, limit = 20): Promise<MergeHistoryRow[]> {
  const r = await db.query<Omit<MergeHistoryRow, 'sources'> & { sources: MergeSourceSnapshot[] }>(
    `SELECT id AS merge_id, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created_at,
            target_id, target_name_after AS target_name, sources, merged_transactions
       FROM payee_merges
      WHERE budget_id = $1 AND reverted_at IS NULL
      ORDER BY created_at DESC, id DESC LIMIT $2`,
    [budgetId, limit],
  );
  return r.rows.map((row) => ({ ...row, sources: publicMergeSources(row.sources) }));
}

/** Lock one merge record for undo. */
export async function lockMerge(db: Queryable, budgetId: string, mergeId: string): Promise<StoredMerge | undefined> {
  const r = await db.query(
    'SELECT * FROM payee_merges WHERE id = $1 AND budget_id = $2 FOR UPDATE',
    [mergeId, budgetId],
  );
  return r.rows[0] ? mergeFromRow(r.rows[0] as Record<string, unknown>) : undefined;
}

export async function markMergeReverted(db: Queryable, budgetId: string, mergeId: string): Promise<void> {
  await db.query('UPDATE payee_merges SET reverted_at = now() WHERE id = $1 AND budget_id = $2', [mergeId, budgetId]);
}

export async function lockPayeeForUndo(db: Queryable, budgetId: string, id: string): Promise<MergePayeeRow | undefined> {
  const r = await db.query<MergePayeeRow>(
    `SELECT id, name, hidden, deleted, transfer_account_id,
            default_category_id, transfer_rule, transfer_rule_account_id
       FROM payees WHERE budget_id = $1 AND id = $2 FOR UPDATE`,
    [budgetId, id],
  );
  return r.rows[0];
}

/**
 * Undo the soft delete of a merged source and give it its name back; false when
 * its name is taken. Exact match only: case-variant payees could coexist before
 * the merge (the owner's "Dl *Uberrides" / "DL *UberRides" pairs) and must
 * restore together.
 */
export async function restoreSourcePayee(
  db: Queryable,
  budgetId: string,
  id: string,
  name: string,
  hidden: boolean,
): Promise<boolean> {
  const clash = await db.query(
    'SELECT 1 FROM payees WHERE budget_id = $1 AND id <> $2 AND name = $3 LIMIT 1',
    [budgetId, id, name],
  );
  if ((clash.rowCount ?? 0) > 0) return false;
  const r = await db.query(
    'UPDATE payees SET deleted = false, name = $3, hidden = $4 WHERE id = $1 AND budget_id = $2 AND deleted = true',
    [id, budgetId, name, hidden],
  );
  return (r.rowCount ?? 0) > 0;
}

export interface LedgerTransaction {
  transaction_id: string;
  source_payee_id: string;
}

export async function mergeTransactionLedger(db: Queryable, mergeId: string, budgetId: string): Promise<LedgerTransaction[]> {
  const r = await db.query<LedgerTransaction>(
    'SELECT transaction_id, source_payee_id FROM payee_merge_transactions WHERE merge_id = $1 AND budget_id = $2',
    [mergeId, budgetId],
  );
  return r.rows;
}

/** Live transactions still on the target that came from these restored sources, locked. */
export async function lockRestorableLiveTransactions(
  db: Queryable,
  mergeId: string,
  budgetId: string,
  targetId: string,
  sourceIds: readonly string[],
): Promise<LedgerTransaction[]> {
  if (sourceIds.length === 0) return [];
  const r = await db.query<LedgerTransaction>(
    `SELECT t.id AS transaction_id, m.source_payee_id
       FROM payee_merge_transactions m
       JOIN transactions t ON t.id = m.transaction_id
      WHERE m.merge_id = $1 AND m.budget_id = $2 AND t.budget_id = $2
        AND t.payee_id = $3 AND NOT t.deleted AND m.source_payee_id = ANY($4::text[])
      FOR UPDATE OF t`,
    [mergeId, budgetId, targetId, sourceIds],
  );
  return r.rows;
}

/** Restore deleted transactions that are still on the target to their source payee; returns how many. */
export async function restoreDeletedTransactions(
  db: Queryable,
  mergeId: string,
  budgetId: string,
  targetId: string,
  sourceIds: readonly string[],
): Promise<number> {
  if (sourceIds.length === 0) return 0;
  const r = await db.query<{ id: string; source_payee_id: string }>(
    `UPDATE transactions t SET payee_id = m.source_payee_id
       FROM payee_merge_transactions m
      WHERE m.merge_id = $1 AND m.budget_id = $2 AND t.id = m.transaction_id AND t.budget_id = $2
        AND t.payee_id = $3 AND t.deleted = true AND m.source_payee_id = ANY($4::text[])
     RETURNING t.id, m.source_payee_id`,
    [mergeId, budgetId, targetId, sourceIds],
  );
  if (r.rows.length === 0) return 0;
  await setRowPayees(
    db,
    budgetId,
    r.rows.map((row) => ({ id: row.id, payeeId: row.source_payee_id })),
    true,
  );
  return r.rows.length;
}

export async function restoreRelatedRows(
  db: Queryable,
  mergeId: string,
  budgetId: string,
  table: RelatedPayeeTable,
  targetId: string,
  sourceIds: readonly string[],
): Promise<number> {
  if (sourceIds.length === 0) return 0;
  const r = await db.query(
    `UPDATE public.${table} t SET payee_id = m.source_payee_id
       FROM payee_merge_rows m
      WHERE m.merge_id = $1 AND m.budget_id = $2 AND m.table_name = $3
        AND m.source_payee_id = ANY($4::text[]) AND t.id = m.row_id AND t.budget_id = $2 AND t.payee_id = $5`,
    [mergeId, budgetId, table, sourceIds, targetId],
  );
  return r.rowCount ?? 0;
}

/**
 * Rows this merge moved that are linked as a transfer now: the row shows the transfer payee, and its link remembers the payee it
 * gets back when it is unlinked. Only a link that still remembers the kept payee is corrected; any other payee was chosen later.
 */
export async function restoreLinkPayees(
  db: Queryable,
  mergeId: string,
  budgetId: string,
  targetId: string,
  sourceIds: readonly string[],
): Promise<number> {
  if (sourceIds.length === 0) return 0;
  const r = await db.query(
    `UPDATE transfer_links l SET prev_payee_id = m.source_payee_id
       FROM payee_merge_transactions m
      WHERE m.merge_id = $1 AND m.budget_id = $2 AND m.source_payee_id = ANY($4::text[])
        AND l.transaction_id = m.transaction_id AND l.budget_id = $2 AND l.prev_payee_id = $3`,
    [mergeId, budgetId, targetId, sourceIds],
  );
  return r.rowCount ?? 0;
}

export async function restoreFormerNames(
  db: Queryable,
  mergeId: string,
  budgetId: string,
  targetId: string,
  sourceIds: readonly string[],
): Promise<number> {
  if (sourceIds.length === 0) return 0;
  const r = await db.query(
    `UPDATE transfer_payee_former_names f SET payee_id = m.source_payee_id
       FROM payee_merge_rows m
      WHERE m.merge_id = $1 AND m.budget_id = $2 AND m.table_name = 'transfer_payee_former_names'
        AND m.source_payee_id = ANY($3::text[]) AND f.budget_id = $2 AND f.payee_id = $4 AND f.name = m.row_id
        AND NOT EXISTS (
          SELECT 1 FROM transfer_payee_former_names x
           WHERE x.budget_id = $2 AND x.payee_id = m.source_payee_id AND x.name = m.row_id
        )`,
    [mergeId, budgetId, sourceIds, targetId],
  );
  return r.rowCount ?? 0;
}

export async function mergeRuleLedger(db: Queryable, mergeId: string, budgetId: string): Promise<MergeLedgerRow[]> {
  const r = await db.query<MergeLedgerRow>(
    `SELECT rule_id, action, source_payee_id, match_type, condition FROM payee_merge_rules
      WHERE merge_id = $1 AND budget_id = $2`,
    [mergeId, budgetId],
  );
  return r.rows;
}

/** Take back a rule this merge created, only if it is still exactly as the merge left it on the target. */
export async function deleteMergeRule(
  db: Queryable,
  budgetId: string,
  targetId: string,
  rule: MergeLedgerRow,
): Promise<boolean> {
  const r = await db.query(
    `DELETE FROM payee_renaming_rules
      WHERE budget_id = $1 AND id = $2 AND payee_id = $3 AND match_type = $4 AND condition = $5`,
    [budgetId, rule.rule_id, targetId, rule.match_type, rule.condition],
  );
  return (r.rowCount ?? 0) > 0;
}

/** Give a moved rule back to its payee, only when that payee is live again (or was never merged). */
export async function moveMergeRuleBack(
  db: Queryable,
  budgetId: string,
  targetId: string,
  rule: MergeLedgerRow,
): Promise<boolean> {
  if (!rule.source_payee_id) return false;
  const r = await db.query(
    `UPDATE payee_renaming_rules r SET payee_id = $3
      WHERE r.budget_id = $1 AND r.id = $2 AND r.payee_id = $4 AND r.match_type = $5 AND r.condition = $6
        AND EXISTS (SELECT 1 FROM payees p WHERE p.id = $3 AND p.budget_id = $1 AND p.deleted = false)`,
    [budgetId, rule.rule_id, rule.source_payee_id, targetId, rule.match_type, rule.condition],
  );
  return (r.rowCount ?? 0) > 0;
}
