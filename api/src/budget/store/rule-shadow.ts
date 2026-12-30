/** Budget store: how often the two judgements of a renaming rule differed (`rename_rule_shadow`, 0027, 0030; ../domain/rule-shadow.ts). */
import type { Queryable } from '../../core/db';

export interface ShadowCounts {
  rule_id: string;
  expression: string;
  judged: number;
  /** Of these, the rows it held for, by the JSON or by the columns. */
  held: number;
  /** Rows the typed columns hold for and the JSON does not, and the other way round. */
  takes: number;
  loses: number;
  /** Rows that would get another payee. */
  other_payee: number;
}

/** Add to the counts of these rules; those of an expression the rule no longer has start again. */
export async function addShadowCounts(db: Queryable, budgetId: string, counts: readonly ShadowCounts[]): Promise<void> {
  if (counts.length === 0) return;
  await db.query(
    `INSERT INTO rename_rule_shadow AS s (rule_id, budget_id, expression, judged, held, takes, loses, other_payee, last_difference_at)
     SELECT r.rule_id, $1, r.expression, r.judged, r.held, r.takes, r.loses, r.other_payee, CASE WHEN r.takes + r.loses > 0 THEN now() END
       FROM jsonb_to_recordset($2::jsonb) r(rule_id text, expression text, judged bigint, held bigint, takes bigint, loses bigint, other_payee bigint)
      ORDER BY r.rule_id
     ON CONFLICT (rule_id) DO UPDATE SET
       judged = EXCLUDED.judged + CASE WHEN s.expression = EXCLUDED.expression THEN s.judged ELSE 0 END,
       held = EXCLUDED.held + CASE WHEN s.expression = EXCLUDED.expression THEN s.held ELSE 0 END,
       takes = EXCLUDED.takes + CASE WHEN s.expression = EXCLUDED.expression THEN s.takes ELSE 0 END,
       loses = EXCLUDED.loses + CASE WHEN s.expression = EXCLUDED.expression THEN s.loses ELSE 0 END,
       other_payee = EXCLUDED.other_payee + CASE WHEN s.expression = EXCLUDED.expression THEN s.other_payee ELSE 0 END,
       since = CASE WHEN s.expression = EXCLUDED.expression THEN s.since ELSE now() END,
       last_judged_at = now(),
       last_difference_at = COALESCE(EXCLUDED.last_difference_at, CASE WHEN s.expression = EXCLUDED.expression THEN s.last_difference_at END),
       expression = EXCLUDED.expression`,
    [budgetId, JSON.stringify(counts)],
  );
}

export type StoredShadow = ShadowCounts & { since: string };

export async function listShadowCounts(db: Queryable, budgetId: string): Promise<StoredShadow[]> {
  const res = await db.query<StoredShadow>(
    'SELECT rule_id, expression, judged::float8 AS judged, held::float8 AS held, takes::float8 AS takes, loses::float8 AS loses, other_payee::float8 AS other_payee, since::text AS since FROM rename_rule_shadow WHERE budget_id = $1',
    [budgetId],
  );
  return res.rows;
}
