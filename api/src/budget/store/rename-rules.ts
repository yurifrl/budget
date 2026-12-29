/**
 * Budget store: a payee's renaming rules (`payee_renaming_rules`, 0121). SQL
 * only; every function takes a Queryable and every statement is scoped by
 * budget_id. The matching rules live in shared/domain/payees.ts.
 */
import type { Queryable } from '../../core/db';
import type { RenameRule } from '@shared/domain/payees';
import type { PayeeRuleMatchType } from '@shared/domain/payee-rule-match';

/** The unique index of a rule: one exact (match type, pattern) per budget (races on add/update map to 409). */
export const RENAME_RULE_UNIQUE = 'payee_renaming_rules_exact_key';

export interface RenameRuleRow {
  id: string;
  payee_id: string;
  weight?: number;
  match_type: PayeeRuleMatchType;
  condition: string;
  created_at: string;
}

/** A rule as matching needs it: the rule plus the payee it assigns. */
export interface LoadedRenameRule extends Omit<RenameRule, 'match_type'> {
  weight?: number;
  match_type: PayeeRuleMatchType;
  /** The expression a field rule was converted from, or saved as by an old app. */
  old_condition?: string | null;
  /** The rule's id (a rule read from the payee's old columns has the id it gets when it is made a row). */
  id: string;
  payee_id: string;
  /** The payee is an account's transfer payee: that account. */
  transfer_account_id: string | null;
  /**
   * The payee is the transfer payee of an account that is closed or gone: the rule is kept
   * but never fires (the row keeps its text as an ordinary payee).
   */
  dead: boolean;
}

/** ISO UTC with milliseconds, the one format of `created_at` in the payee list and the rule operations. */
const CREATED_AT = (col: string) => `to_char(${col} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
export const RULE_CREATED_AT = CREATED_AT('r.created_at');
const ROW = `r.id, r.payee_id, r.match_type, r.weight, r.condition, ${RULE_CREATED_AT} AS created_at`;
const RETURNING = `weight, id, payee_id, match_type, condition, ${CREATED_AT('created_at')} AS created_at`;

/**
 * Every rule a payee (or the whole budget) has, as rows (id, payee_id, match_type, condition, created_at, seq).
 * `budget` / `payee` are SQL expressions of the caller.
 */
export const allRulesSql = (budget: string, payee: string | null = null) => `(
  SELECT r.id, r.payee_id, r.match_type, r.weight, r.condition, r.created_at, r.seq
    FROM payee_renaming_rules r WHERE r.budget_id = ${budget}${payee ? ` AND r.payee_id = ${payee}` : ''}
)`;

/**
 * Every rule of the budget's live payees, in the order `pickRule` breaks its last ties with: the rule's own
 * created_at, then its creation sequence, then id. An old `metadata` rule the conversion (`domain/rule-conversion.ts`)
 * has not looked at yet, or could not convert, is matched as the expression it is.
 */
export async function loadBudgetRules(db: Queryable, budgetId: string): Promise<LoadedRenameRule[]> {
  const res = await db.query<LoadedRenameRule>(
    `SELECT r.id::text AS id, r.payee_id, r.match_type, r.weight, r.condition, ${RULE_ALIAS_SQL} AS old_condition,
            p.name AS replacement, p.transfer_account_id,
            (p.transfer_account_id IS NOT NULL AND (a.id IS NULL OR a.deleted OR a.closed OR a.budget_id <> p.budget_id)) AS dead
       FROM ${allRulesSql('$1')} r
       JOIN payees p ON p.id = r.payee_id AND p.budget_id = $1 AND p.deleted = false
       LEFT JOIN accounts a ON a.id = p.transfer_account_id
      ORDER BY r.created_at, r.seq, r.id`,
    [budgetId],
  );
  return res.rows;
}

/** The expression field rule `r` was converted from or written as: what it is judged by, and what an old app calls it (`domain/rule-wire.ts`). */
export const RULE_ALIAS_SQL = `(SELECT c.old_condition FROM rename_rule_conversions c WHERE c.rule_id = r.id AND r.match_type = 'field' AND c.new_condition = r.condition AND NOT c.shown_only)`;

/** A stored rule with its alias. */
export type RenameRuleWithAlias = RenameRuleRow & { alias: string | null };

/**
 * Keep `expression` as what an old app calls the field rule `condition`, also after the rule is removed. The rule is judged by it
 * too, unless it is `shownOnly`: the text such an app was given for a rule that never was an expression.
 */
export async function saveRuleAlias(db: Queryable, budgetId: string, ruleId: string, expression: string, condition: string, shownOnly = false): Promise<void> {
  await db.query(
    `INSERT INTO rename_rule_conversions (rule_id, budget_id, old_condition, new_condition, shown_only, rows_before) VALUES ($1, $2, $3, $4, $5, 0)
     ON CONFLICT (rule_id) DO UPDATE SET old_condition = EXCLUDED.old_condition, new_condition = EXCLUDED.new_condition, shown_only = EXCLUDED.shown_only,
                                         reason = NULL, decided_at = now()`,
    [ruleId, budgetId, expression, condition, shownOnly],
  );
}

/** The field rule is judged by its fields from now on. */
export async function deleteRuleAlias(db: Queryable, budgetId: string, ruleId: string): Promise<void> {
  await db.query('DELETE FROM rename_rule_conversions WHERE budget_id = $1 AND rule_id = $2', [budgetId, ruleId]);
}

/** The reason kept with a removed `metadata` rule the conversion had not looked at (`UnconvertedRule`). */
const NOT_CHECKED = 'not_checked';

/** Remember a `metadata` rule that is being removed, with why it was not converted, for the undo of its removal. */
export async function keepRemovedExpression(db: Queryable, budgetId: string, ruleId: string, expression: string): Promise<void> {
  await db.query(
    `INSERT INTO rename_rule_conversions AS c (rule_id, budget_id, old_condition, reason, rows_before) VALUES ($1, $2, $3, $4, 0)
     ON CONFLICT (rule_id) DO UPDATE SET old_condition = EXCLUDED.old_condition, new_condition = NULL, reason = COALESCE(c.reason, EXCLUDED.reason), decided_at = now()`,
    [ruleId, budgetId, expression, NOT_CHECKED],
  );
}

/** The id a `metadata` rule on `expression` had that was removed within the last hour; null when there is none. */
export async function findRemovedExpression(db: Queryable, budgetId: string, expression: string): Promise<string | null> {
  const res = await db.query<{ rule_id: string }>(
    `SELECT c.rule_id FROM rename_rule_conversions c
      WHERE c.budget_id = $1 AND c.old_condition = $2 AND c.new_condition IS NULL AND c.decided_at > now() - interval '1 hour'
        AND NOT EXISTS (SELECT 1 FROM payee_renaming_rules r WHERE r.id = c.rule_id)
      ORDER BY c.decided_at DESC, c.rule_id LIMIT 1`,
    [budgetId, expression],
  );
  return res.rows[0]?.rule_id ?? null;
}

/** Was a field rule with this condition removed within the last hour? Then adding it is the undo of that. */
export async function fieldRuleJustRemoved(db: Queryable, budgetId: string, condition: string): Promise<boolean> {
  const res = await db.query(
    `SELECT 1 FROM rename_rule_conversions c
      WHERE c.budget_id = $1 AND c.new_condition = $2 AND c.decided_at > now() - interval '1 hour'
        AND NOT EXISTS (SELECT 1 FROM payee_renaming_rules r WHERE r.id = c.rule_id)
      LIMIT 1`,
    [budgetId, condition],
  );
  return res.rowCount !== 0;
}

/** The rule put back is listed with the reason the removed one had. */
export async function moveRemovedReason(db: Queryable, budgetId: string, removedId: string, ruleId: string): Promise<void> {
  await db.query('UPDATE rename_rule_conversions SET rule_id = $3 WHERE budget_id = $1 AND rule_id = $2 AND reason <> $4', [budgetId, removedId, ruleId, NOT_CHECKED]);
}

/**
 * The field rule known as `expression` in the budget; null when there is none. A removed rule is known for an
 * hour, for the Undo of its removal: later the expression only says what it says. Two rules can be known by one expression:
 * `restoring` takes one the budget does not have now first, else one it has.
 */
export async function findRuleByAlias(db: Queryable, budgetId: string, expression: string, restoring: boolean): Promise<{ condition: string; shown_only: boolean } | null> {
  const res = await db.query<{ condition: string; shown_only: boolean }>(
    `SELECT c.new_condition AS condition, c.shown_only
       FROM rename_rule_conversions c
       CROSS JOIN LATERAL (SELECT EXISTS (SELECT 1 FROM payee_renaming_rules r WHERE r.budget_id = c.budget_id AND r.match_type = 'field' AND r.condition = c.new_condition) AS stored) now
      WHERE c.budget_id = $1 AND c.old_condition = $2 AND c.new_condition IS NOT NULL
        AND (now.stored OR c.decided_at > now() - interval '1 hour')
      ORDER BY now.stored = $3, c.decided_at DESC, c.rule_id LIMIT 1`,
    [budgetId, expression, restoring],
  );
  return res.rows[0] ?? null;
}

export async function isTransferPayee(db: Queryable, budgetId: string, payeeId: string): Promise<boolean> {
  const res = await db.query('SELECT 1 FROM payees WHERE budget_id = $1 AND id = $2 AND transfer_account_id IS NOT NULL', [budgetId, payeeId]);
  return res.rowCount !== 0;
}

const ROWS = (budget: string, payee: string) =>
  `SELECT r.id, r.payee_id, r.match_type, r.weight, r.condition, ${RULE_CREATED_AT} AS created_at, ${RULE_ALIAS_SQL} AS alias FROM ${allRulesSql(budget, payee)} r`;

export async function listPayeeRules(db: Queryable, budgetId: string, payeeId: string): Promise<RenameRuleWithAlias[]> {
  const res = await db.query<RenameRuleWithAlias>(`${ROWS('$1', '$2')} ORDER BY r.created_at, r.seq NULLS LAST, r.id`, [budgetId, payeeId]);
  return res.rows;
}

export async function getRule(db: Queryable, budgetId: string, payeeId: string, ruleId: string): Promise<RenameRuleWithAlias | undefined> {
  const res = await db.query<RenameRuleWithAlias>(`${ROWS('$1', '$2')} WHERE r.id = $3`, [budgetId, payeeId, ruleId]);
  return res.rows[0];
}

/**
 * The rule (and its payee's name) that already says the same thing as a NEW rule in the budget (same match
 * type, same lower-cased pattern: main treated those as one; an old metadata expression only when it is identical, since case
 * matters inside it), other than `exceptRuleId`. Rules that already
 * collide (the migration keeps both) are not looked at: only a write that adds or changes a rule asks.
 */
export async function findRuleHolder(
  db: Queryable,
  budgetId: string,
  matchType: string,
  condition: string,
  exceptRuleId: string | null = null,
): Promise<{ id: string; payee_id: string; payee_name: string } | undefined> {
  const res = await db.query<{ id: string; payee_id: string; payee_name: string }>(
    `SELECT r.id, r.payee_id, p.name AS payee_name
       FROM payee_renaming_rules r JOIN payees p ON p.id = r.payee_id
      WHERE r.budget_id = $1 AND r.match_type = $2
        AND CASE WHEN $2 = 'metadata' THEN r.condition = $3::text ELSE lower(r.condition) = lower($3::text) END
        AND ($4::text IS NULL OR r.id <> $4::text)
      LIMIT 1`,
    [budgetId, matchType, condition, exceptRuleId],
  );
  return res.rows[0];
}

export async function insertRule(db: Queryable, budgetId: string, payeeId: string, matchType: string, condition: string, weight = 0): Promise<RenameRuleRow> {
  const res = await db.query<RenameRuleRow>(
    `INSERT INTO payee_renaming_rules (budget_id, payee_id, match_type, condition, weight) VALUES ($1, $2, $3, btrim($4), $5)
     RETURNING ${RETURNING}`,
    [budgetId, payeeId, matchType, condition, weight],
  );
  return res.rows[0]!;
}

export async function updateRule(db: Queryable, budgetId: string, payeeId: string, ruleId: string, matchType: string, condition: string, weight?: number): Promise<RenameRuleRow | undefined> {
  const res = await db.query<RenameRuleRow>(
    `UPDATE payee_renaming_rules SET match_type = $4, condition = btrim($5), weight = coalesce($6, weight)
      WHERE budget_id = $1 AND payee_id = $2 AND id = $3
      RETURNING ${RETURNING}`,
    [budgetId, payeeId, ruleId, matchType, condition, weight],
  );
  return res.rows[0];
}

export async function deleteRule(db: Queryable, budgetId: string, payeeId: string, ruleId: string): Promise<boolean> {
  const res = await db.query('DELETE FROM payee_renaming_rules WHERE budget_id = $1 AND payee_id = $2 AND id = $3', [budgetId, payeeId, ruleId]);
  return res.rowCount !== 0;
}

export async function deletePayeeRules(db: Queryable, budgetId: string, payeeId: string): Promise<void> {
  await db.query('DELETE FROM payee_renaming_rules WHERE budget_id = $1 AND payee_id = $2', [budgetId, payeeId]);
}

/** Rules per payee of the budget (repair report). */
export async function rulesByPayee(db: Queryable, budgetId: string): Promise<Map<string, RenameRuleRow[]>> {
  const res = await db.query<RenameRuleRow>(
    `SELECT ${ROW} FROM payee_renaming_rules r WHERE r.budget_id = $1 ORDER BY r.created_at, r.seq`,
    [budgetId],
  );
  const map = new Map<string, RenameRuleRow[]>();
  for (const row of res.rows) map.set(row.payee_id, [...(map.get(row.payee_id) ?? []), row]);
  return map;
}

/** The rules of a budget, with the expressions they come from, copied into another (`payeeMap`: temp table `pay_map(old, new)` of the caller). */
export async function copyBudgetRules(db: Queryable, fromBudgetId: string, toBudgetId: string): Promise<void> {
  await db.query(
    `INSERT INTO payee_renaming_rules (budget_id, payee_id, match_type, weight, condition, created_at)
     SELECT $2, pm.new, r.match_type, r.weight, r.condition, r.created_at
       FROM payee_renaming_rules r JOIN pay_map pm ON pm.old = r.payee_id
      WHERE r.budget_id = $1
      ORDER BY r.created_at, r.seq`,
    [fromBudgetId, toBudgetId],
  );
  await db.query(
    `INSERT INTO rename_rule_conversions (rule_id, budget_id, old_condition, new_condition, rows_before, rows_after)
     SELECT copy.id, $2, c.old_condition, c.new_condition, c.rows_before, c.rows_after
       FROM payee_renaming_rules r
       JOIN rename_rule_conversions c ON c.rule_id = r.id AND c.new_condition = r.condition AND NOT c.shown_only
       JOIN pay_map pm ON pm.old = r.payee_id
       JOIN payee_renaming_rules copy ON copy.budget_id = $2 AND copy.payee_id = pm.new AND copy.match_type = r.match_type AND copy.condition = r.condition
      WHERE r.budget_id = $1 AND r.match_type = 'field'`,
    [fromBudgetId, toBudgetId],
  );
}

/**
 * Run a rule write under a savepoint: `{ ok: false }` when it hit the exact-rule unique index (a racing writer got
 * there first), any other error propagates. The caller's transaction survives either way.
 */
export async function guardRuleWrite<T>(db: Queryable, write: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false }> {
  await db.query('SAVEPOINT rule_write');
  try {
    const value = await write();
    await db.query('RELEASE SAVEPOINT rule_write');
    return { ok: true, value };
  } catch (err) {
    await db.query('ROLLBACK TO SAVEPOINT rule_write');
    await db.query('RELEASE SAVEPOINT rule_write');
    const pgErr = err as { code?: string; constraint?: string };
    if (pgErr.code === '23505' && pgErr.constraint === RENAME_RULE_UNIQUE) return { ok: false };
    throw err;
  }
}
