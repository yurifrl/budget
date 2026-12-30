/**
 * Budget store: turning `metadata` renaming rules into field rules (budget-xbap; `rename_rule_conversions`, 0022). The decisions
 * are in ../domain/rule-conversion.ts. `listRowsForConversion` reads the stored JSON to compare it with the typed columns; it goes
 * away with the JSON.
 */
import type { BankFields } from '@shared/domain/field-rule';
import type { ConversionReason } from '@shared/domain/metadata-rule-conversion';
import type { PayeeRuleMatchType } from '@shared/domain/payee-rule-match';
import type { KeptRecord } from '@shared/domain/typed-expression';

import { backfillDoneSql, keptSide, sidesFromJson } from '../../connections';
import type { Queryable } from '../../core/db';
import { BANK_FIELDS_JOINS, BANK_FIELDS_SQL, BANK_TEXT_SQL, KEPT_JOINS, KEPT_SQL } from './bank-fields';
import { RULE_ALIAS_SQL, RULE_CREATED_AT } from './rename-rules';
import { STATEMENT_ROW_LACKING_SQL } from './statement-rows';
import { ROW_METADATA_SQL } from './transfers';

export async function budgetsWithMetadataRules(db: Queryable): Promise<string[]> {
  const res = await db.query<{ budget_id: string }>("SELECT DISTINCT budget_id FROM payee_renaming_rules WHERE match_type = 'metadata' ORDER BY 1");
  return res.rows.map((row) => row.budget_id);
}

/** Budgets with a rule that is or was an expression. */
export async function budgetsWithExpressions(db: Queryable): Promise<string[]> {
  const res = await db.query<{ budget_id: string }>(
    `SELECT DISTINCT r.budget_id FROM payee_renaming_rules r WHERE r.match_type = 'metadata' OR ${RULE_ALIAS_SQL} IS NOT NULL ORDER BY 1`,
  );
  return res.rows.map((row) => row.budget_id);
}

export interface MetadataRule {
  id: string;
  payee_id: string;
  payee_name: string;
  condition: string;
  weight: number;
  created_at: string;
  /** The order rules of one moment were made in. */
  seq: number;
  /** The payee is an account's transfer payee: that account. */
  transfer_account_id: string | null;
  /** Its payee is gone, or its account is closed or gone: it did not fire before either. */
  dead: boolean;
}

const RULE_TARGET = `p.transfer_account_id,
            (p.deleted OR (p.transfer_account_id IS NOT NULL AND (a.id IS NULL OR a.deleted OR a.closed OR a.budget_id <> p.budget_id))) AS dead`;

/** The budget's rules that are still jq expressions, oldest first (the order that broke their ties). */
export async function listMetadataRules(db: Queryable, budgetId: string): Promise<MetadataRule[]> {
  const res = await db.query<MetadataRule>(
    `SELECT r.id, r.payee_id, p.name AS payee_name, r.condition, r.weight, ${RULE_CREATED_AT} AS created_at, r.seq::float8 AS seq, ${RULE_TARGET}
       FROM payee_renaming_rules r JOIN payees p ON p.id = r.payee_id LEFT JOIN accounts a ON a.id = p.transfer_account_id
      WHERE r.budget_id = $1 AND r.match_type = 'metadata' ORDER BY r.created_at, r.seq, r.id`,
    [budgetId],
  );
  return res.rows;
}

export interface OtherRule {
  id: string;
  payee_id: string;
  match_type: PayeeRuleMatchType;
  condition: string;
  weight: number;
  created_at: string;
  seq: number;
  old_condition: string | null;
  transfer_account_id: string | null;
}

/** The budget's other rules that can fire, oldest first: who gets a row an old rule does not win. */
export async function listOtherRules(db: Queryable, budgetId: string): Promise<OtherRule[]> {
  const res = await db.query<OtherRule>(
    `SELECT x.id, x.payee_id, x.match_type, x.condition, x.weight, x.created_at, x.seq, x.old_condition, x.transfer_account_id
       FROM (SELECT r.payee_id, r.match_type, r.condition, r.weight, ${RULE_CREATED_AT} AS created_at, ${RULE_ALIAS_SQL} AS old_condition,
                    r.seq::float8 AS seq, r.id, ${RULE_TARGET}
               FROM payee_renaming_rules r JOIN payees p ON p.id = r.payee_id LEFT JOIN accounts a ON a.id = p.transfer_account_id
              WHERE r.budget_id = $1 AND r.match_type <> 'metadata') x
      WHERE NOT x.dead ORDER BY x.created_at, x.seq, x.id`,
    [budgetId],
  );
  return res.rows;
}

export interface ConversionRow {
  id: string;
  date: string;
  /** Signed milliunits. */
  amount: number;
  bank_text: string | null;
  /** Null for a row stored without its JSON. */
  metadata: unknown;
  bank_fields: BankFields;
  /** What the typed tables keep of the JSON. */
  kept: KeptRecord | null;
  /** The typed copy of its JSON exists (a row of a provider without tables of its own has none to wait for). */
  filled: boolean;
}

type StoredRow = ConversionRow & {
  /** A backfill will still write its columns. */
  waiting: boolean;
};

/** A page of the budget's live rows with their JSON and its typed copy as stored, and both sides of a payment while the JSON has to say them. */
async function readRows(db: Queryable, budgetId: string, after: string, limit: number) {
  const { rows } = await db.query<StoredRow>(
    `SELECT t.id, t.date::text AS date, t.amount::float8 AS amount, ${BANK_TEXT_SQL} AS bank_text, ${ROW_METADATA_SQL} AS metadata, ${BANK_FIELDS_SQL} AS bank_fields,
            ${KEPT_SQL} AS kept,
            CASE WHEN cs.transaction_id IS NOT NULL THEN pt.transaction_id IS NOT NULL OR cs.provider <> 'pluggy'
                 ELSE NOT ${STATEMENT_ROW_LACKING_SQL} AND (op.transaction_id IS NOT NULL OR sr.transaction_id IS NOT NULL) END AS filled,
            CASE WHEN cs.transaction_id IS NULL THEN ${STATEMENT_ROW_LACKING_SQL}
                 ELSE pt.transaction_id IS NULL AND cs.provider = 'pluggy' AND NOT ${backfillDoneSql('t.budget_id')} END AS waiting
       FROM transactions t
       LEFT JOIN connection_transactions cs ON cs.transaction_id = t.id${BANK_FIELDS_JOINS}${KEPT_JOINS}
      WHERE t.budget_id = $1 AND t.id > $2 AND NOT t.deleted
      ORDER BY t.id LIMIT $3`,
    [budgetId, after, limit],
  );
  const sides = await sidesFromJson(db, budgetId, rows.map((row) => row.id));
  return rows.map((row) => {
    const sent = sides.get(row.id);
    return { row, sent: sent && { payer: keptSide(sent.payer), receiver: keptSide(sent.receiver) } };
  });
}

/** The rows as they will be once the backfills are done: both sides of a payment also before they are stored. */
export async function listRowsForConversion(db: Queryable, budgetId: string, after: string, limit: number): Promise<ConversionRow[]> {
  return (await readRows(db, budgetId, after, limit)).map(({ row: { waiting: _waiting, ...row }, sent }) => {
    if (row.kept && sent) Object.assign(row.kept.paymentData, sent);
    return row;
  });
}

/** The rows with nothing but their stored columns in `kept`, also where a backfill has still to write them (`waiting`). */
export async function listStoredRows(db: Queryable, budgetId: string, after: string, limit: number): Promise<StoredRow[]> {
  return (await readRows(db, budgetId, after, limit)).map(({ row, sent }) => {
    const { payer = null, receiver = null } = row.kept?.paymentData ?? {};
    return { ...row, waiting: row.waiting || (sent !== undefined && !Bun.deepEquals({ payer, receiver }, sent)) };
  });
}

export interface ConversionRecord {
  ruleId: string;
  oldCondition: string;
  newCondition: string | null;
  reason: ConversionReason | null;
  rowsBefore: number;
  rowsAfter: number | null;
}

/** Note what was decided, unless a person changed or removed the rule meanwhile. */
export async function recordConversion(db: Queryable, budgetId: string, record: ConversionRecord): Promise<void> {
  await db.query(
    `INSERT INTO rename_rule_conversions AS c (rule_id, budget_id, old_condition, new_condition, reason, rows_before, rows_after)
     SELECT $1, $2, $3, $4, $5, $6, $7
      WHERE EXISTS (SELECT 1 FROM payee_renaming_rules r WHERE r.id = $1 AND r.budget_id = $2 AND r.condition = COALESCE($4, $3))
     ON CONFLICT (rule_id) DO UPDATE
       SET old_condition = EXCLUDED.old_condition, new_condition = EXCLUDED.new_condition, reason = EXCLUDED.reason,
           rows_before = EXCLUDED.rows_before, rows_after = EXCLUDED.rows_after, decided_at = now()
     WHERE (c.old_condition, c.new_condition, c.reason, c.rows_before, c.rows_after)
           IS DISTINCT FROM (EXCLUDED.old_condition, EXCLUDED.new_condition, EXCLUDED.reason, EXCLUDED.rows_before, EXCLUDED.rows_after)`,
    [record.ruleId, budgetId, record.oldCondition, record.newCondition, record.reason, record.rowsBefore, record.rowsAfter],
  );
}

/**
 * Make the rule a field rule: same id, payee, weight and age. False when it is no longer the rule that was read: a person changed
 * or removed it while the rows were gone through (their screens do not wait for the import lock).
 */
export async function rewriteRule(db: Queryable, budgetId: string, rule: Pick<MetadataRule, 'id' | 'condition'>, condition: string): Promise<boolean> {
  const res = await db.query(
    "UPDATE payee_renaming_rules SET match_type = 'field', condition = $3 WHERE budget_id = $1 AND id = $2 AND match_type = 'metadata' AND condition = $4",
    [budgetId, rule.id, condition, rule.condition],
  );
  return res.rowCount === 1;
}

/**
 * The undo of a payee consolidation, and of a step in Categorize, takes a rule back only while it still says what was recorded:
 * the records follow the rule.
 */
export async function rewriteUndoRecords(db: Queryable, budgetId: string, ruleId: string, oldCondition: string, condition: string): Promise<void> {
  await db.query(
    `UPDATE payee_merge_rules SET match_type = 'field', condition = $4
      WHERE budget_id = $1 AND rule_id = $2 AND match_type = 'metadata' AND condition = $3`,
    [budgetId, ruleId, oldCondition, condition],
  );
  const steps = await db.query<{ run_id: string; receipt: Receipt }>(
    'SELECT run_id, receipt FROM payee_group_steps WHERE budget_id = $1 AND strpos(receipt::text, $2) > 0 FOR UPDATE',
    [budgetId, ruleId],
  );
  for (const { run_id: runId, receipt } of steps.rows) {
    let changed = false;
    for (const step of receipt.changes ?? [receipt]) {
      for (const rule of step.added ?? []) {
        if (rule.id !== ruleId || rule.match_type !== 'metadata' || rule.condition !== oldCondition) continue;
        rule.match_type = 'field';
        rule.condition = condition;
        changed = true;
      }
    }
    if (changed) await db.query('UPDATE payee_group_steps SET receipt = $3 WHERE budget_id = $1 AND run_id = $2', [budgetId, runId, receipt]);
  }
}

interface ReceiptStep {
  added?: { id: string; match_type: string; condition: string }[];
}
type Receipt = ReceiptStep & { changes?: ReceiptStep[] };

export interface UnconvertedRule {
  rule_id: string;
  payee_id: string;
  payee_name: string;
  condition: string;
  reason: ConversionReason | 'not_checked';
  rows: number | null;
}

/** The rules of live payees that are still jq expressions, and why. */
export async function listUnconvertedRules(db: Queryable, budgetId: string): Promise<UnconvertedRule[]> {
  const res = await db.query<UnconvertedRule>(
    `SELECT r.id AS rule_id, r.payee_id, p.name AS payee_name, r.condition,
            COALESCE(c.reason, 'not_checked') AS reason, c.rows_before AS rows
       FROM payee_renaming_rules r
       JOIN payees p ON p.id = r.payee_id AND NOT p.deleted
       LEFT JOIN rename_rule_conversions c ON c.rule_id = r.id
      WHERE r.budget_id = $1 AND r.match_type = 'metadata'
      ORDER BY p.name, r.created_at, r.seq`,
    [budgetId],
  );
  return res.rows;
}
