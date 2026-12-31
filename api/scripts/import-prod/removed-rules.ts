/**
 * Undo records (`payee_merge_rules`, `payee_group_steps`) keep the condition of each rule they touched, and that of a rule on the
 * bank data (`field`, or `metadata` before it was converted) can have somebody's document in it, long after the rule is gone. An undo compares the text with the rule
 * of that id: when no rule in the copy has it, it can never match, so the copy gets a fixed text instead, and the undo changes
 * the same rows. Only the name it lists for the rule it skipped is the fixed text. The record itself stays, because an undo
 * counts them.
 */
import type { PreparedTable } from './map';

type Row = Readonly<Record<string, unknown>>;

interface Step {
  added?: { id: string; match_type: string; condition: string }[];
}

const REPLACED = '(removed rule)';
const ON_BANK_DATA: readonly unknown[] = ['field', 'metadata'];

export function withoutRemovedRules(tables: readonly PreparedTable[]): PreparedTable[] {
  const key = (id: unknown, matchType: unknown, condition: unknown): string => JSON.stringify([id, matchType, condition]);
  const rules = tables.find((t) => t.table === 'payee_renaming_rules')?.rows ?? [];
  const live = new Set(rules.map((r) => key(r.id, r.match_type, r.condition)));
  const conditionOf = (id: unknown, matchType: unknown, condition: unknown): unknown =>
    ON_BANK_DATA.includes(matchType) && !live.has(key(id, matchType, condition)) ? REPLACED : condition;

  const stepOf = <S extends Step>(step: S): S =>
    step.added ? { ...step, added: step.added.map((r) => ({ ...r, condition: conditionOf(r.id, r.match_type, r.condition) })) } : step;
  const rewrite: Readonly<Record<string, (row: Row) => Row>> = {
    payee_merge_rules: (row) => ({ ...row, condition: conditionOf(row.rule_id, row.match_type, row.condition) }),
    payee_group_steps: (row) => {
      // One step, or a batch of them (`Receipt` in api/src/budget/store/payee-group-steps.ts).
      const receipt = row.receipt as Step & { changes?: Step[] };
      return { ...row, receipt: receipt.changes ? { ...receipt, changes: receipt.changes.map(stepOf) } : stepOf(receipt) };
    },
  };
  return tables.map((t) => {
    const change = rewrite[t.table];
    return change ? { table: t.table, rows: t.rows.map(change) } : t;
  });
}
