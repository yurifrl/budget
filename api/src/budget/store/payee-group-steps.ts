import { isDeepStrictEqual } from 'node:util';
import type { Pool, PoolClient } from 'pg';
import { HttpError } from '../../core/validate';
import { undoPayeeMerge } from '../domain/payee-merge';
import { setRowPayees, withImportLock } from './rename-apply';
import { readPayeeHints, removeUnusedPayee, writePayeeHints, type PayeeHints } from './payee-merge';
import { lockPayeeAnswer, writePayeeAnswer } from './payees';

interface Assignment {
  target: string;
  /** The step created the target, so its undo takes it away again. */
  created?: boolean;
  /** The category suggestions of the names involved, around the step. Null: none. */
  hints?: { before: PayeeHints; after: PayeeHints };
  category: string | null;
  expectedDefault: string | null;
  before: NonNullable<Awaited<ReturnType<typeof lockPayeeAnswer>>>;
  added: { id: string; condition: string; match_type: string; weight: number }[];
  changedWeights: { id: string; from: number; to: number }[];
  mergeId: string | null;
  rows: { id: string; payee_id: string | null; category_id: string | null }[];
}
type CategoryChange = { category: string; rows: Assignment['rows']; learned: string[] };
export type Receipt = { changes: Assignment[]; classifications?: CategoryChange[] };
// Older jobs wrote a single category change per receipt.
type StoredReceipt = Assignment | (Receipt & { classification?: CategoryChange });

/** Undo one history entry from Payees, leaving siblings in a batch undoable.
 * The caller holds the same exclusive budget lock as the group worker. */
export async function undoDirectoryConsolidation(db: PoolClient, budgetId: string, mergeId: string) {
  const linked = await db.query<{ run_id: string; receipt: StoredReceipt }>(
    `select s.run_id, s.receipt from payee_merges m join payee_group_steps s
       on s.budget_id=m.budget_id and s.run_id=m.group_run_id
      where m.budget_id=$1 and m.id=$2 and m.reverted_at is null for update of s`,
    [budgetId, mergeId],
  );
  const step = linked.rows[0];
  if (!step) return undoPayeeMerge(db, budgetId, mergeId);
  const changes = 'changes' in step.receipt ? step.receipt.changes : [step.receipt];
  const match = changes.find((c) => c.mergeId === mergeId);
  if (!match) throw new HttpError(409, 'Consolidation changed');
  // A step that also categorized has this one change, and the categories rest on its payee.
  if (changes.length === 1 && 'changes' in step.receipt)
    for (const change of step.receipt.classifications ?? []) await restoreCategories(db, budgetId, change);
  const { undone } = await restoreAssignment(db, budgetId, match);
  if (!undone) throw new HttpError(409, 'Consolidation changed');
  const remaining = changes.filter((c) => c !== match);
  if (remaining.length) {
    const count = remaining.reduce((sum, c) => sum + c.rows.length, 0);
    await db.query('update payee_group_steps set receipt=$3 where budget_id=$1 and run_id=$2', [
      budgetId,
      step.run_id,
      { changes: remaining, count },
    ]);
  } else {
    await db.query('delete from payee_group_steps where budget_id=$1 and run_id=$2', [budgetId, step.run_id]);
  }
  return undone;
}

/** A receipt is scoped to its creating budget. Never undo a later payee or category change. */
export function undoGroup(pool: Pool, b: string, runId: string) {
  return withImportLock(pool, b, async (db) => {
    const step = await db.query<{ receipt: StoredReceipt }>(
      'select receipt from payee_group_steps where budget_id=$1 and run_id=$2 for update',
      [b, runId],
    );
    const receipt = step.rows[0]?.receipt;
    if (!receipt) throw new HttpError(404, 'Group step unavailable');
    // One step can move a payment and categorize it: count it once.
    const restored = new Set<string>();
    if ('changes' in receipt) {
      const classifications = receipt.classifications ?? (receipt.classification ? [receipt.classification] : []);
      for (const change of classifications) {
        await restoreCategories(db, b, change);
        for (const row of change.rows) restored.add(row.id);
      }
    }
    const steps = 'changes' in receipt ? receipt.changes.reverse() : [receipt];
    for (const step of steps) for (const id of (await restoreAssignment(db, b, step)).ids) restored.add(id);
    await db.query('delete from payee_group_steps where budget_id=$1 and run_id=$2', [b, runId]);
    return { restored: restored.size };
  });
}

async function restoreCategories(db: PoolClient, b: string, { category, rows, learned }: CategoryChange) {
  const result = await db.query(
    `update transactions t set category_id=v.category_id
    from unnest($2::text[],$3::text[],$4::text[]) v(id,payee_id,category_id)
    where t.budget_id=$1 and t.id=v.id and t.payee_id is not distinct from v.payee_id and t.category_id=$5
    and not t.deleted and t.transfer_transaction_id is null and t.transfer_account_id is null`,
    [b, rows.map((r) => r.id), rows.map((r) => r.payee_id), rows.map((r) => r.category_id), category],
  );
  if (result.rowCount !== rows.length) throw new HttpError(409, 'Payments changed');
  await db.query(
    'update payees set default_category_id=null where budget_id=$1 and id=any($2::text[]) and default_category_id=$3',
    [b, learned, category],
  );
}

async function restoreAssignment(db: PoolClient, b: string, receipt: Assignment) {
  const { target, before, added, category, rows, hints } = receipt;
  const currentHints = hints ? await readPayeeHints(db, b) : {};
  const answer = await lockPayeeAnswer(db, target, b);
  if (!answer || answer.default_category_id !== (receipt.expectedDefault ?? category))
    throw new HttpError(409, 'Payee changed');
  const current = await db.query<{ id: string }>(
    `select id from transactions where budget_id=$1 and id=any($2::text[]) and payee_id=$3 and ($4::text is null or category_id=$4)
    and not deleted and transfer_transaction_id is null and transfer_account_id is null for update`,
    [b, rows.map((r) => r.id), target, category],
  );
  const ids = new Set(current.rows.map((r) => r.id));
  const restore = rows.filter((r) => ids.has(r.id));
  if (!category && restore.length !== rows.length) throw new HttpError(409, 'Payments changed');
  let undone;
  if (receipt.mergeId) {
    if (restore.length !== rows.length) throw new HttpError(409, 'Payments changed');
    undone = await undoPayeeMerge(db, b, receipt.mergeId);
    if (undone.skipped.length) throw new HttpError(409, 'Consolidation changed');
  }
  for (const change of receipt.changedWeights ?? []) {
    const restored = await db.query(
      'update payee_renaming_rules set weight=$4 where budget_id=$1 and id=$2 and weight=$3 and payee_id=$5',
      [b, change.id, change.to, change.from, target],
    );
    if (!restored.rowCount) throw new HttpError(409, 'Rule changed');
  }
  const deleted = await db.query(
    `delete from payee_renaming_rules where budget_id=$1 and payee_id=$2 and exists(
        select 1 from jsonb_to_recordset($3::jsonb) v(id text,condition text,match_type text,weight int)
        where v.id=payee_renaming_rules.id and v.condition=payee_renaming_rules.condition
        and v.match_type=payee_renaming_rules.match_type and v.weight=payee_renaming_rules.weight)`,
    [b, target, JSON.stringify(added)],
  );
  if (deleted.rowCount !== added.length) throw new HttpError(409, 'Rules changed');
  if (before.group_source !== undefined)
    await db.query('update payees set group_source=$3 where budget_id=$1 and id=$2', [b, target, before.group_source]);
  await writePayeeAnswer(
    db,
    target,
    b,
    before.default_category_id ? { kind: 'category', category_id: before.default_category_id } : null,
  );
  await setRowPayees(
    db,
    b,
    restore.map((r) => ({ id: r.id, payeeId: r.payee_id })),
  );
  if (category)
    await db.query(
      `update transactions t set category_id=v.category_id from unnest($2::text[],$3::text[]) v(id,category_id)
     where t.id=v.id and t.budget_id=$1`,
      [b, restore.map((r) => r.id), restore.map((r) => r.category_id)],
    );
  if (receipt.created) await removeUnusedPayee(db, b, target);
  // The merge undo dropped the suggestions. Put back those nobody asked Jev for again since.
  if (hints)
    await writePayeeHints(
      db,
      b,
      Object.fromEntries(
        Object.entries(hints.before).filter(([name]) => isDeepStrictEqual(currentHints[name] ?? null, hints.after[name])),
      ),
    );
  return {
    ids: restore.map((r) => r.id),
    undone: undone && {
      ...undone,
      restored_transactions: restore.length,
      restored_rules: undone.restored_rules + added.length + (receipt.changedWeights?.length ?? 0),
    },
  };
}
