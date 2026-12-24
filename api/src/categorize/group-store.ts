import { createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { groupDraft, type GroupApply, type GroupDraft, type MergeItem } from '@shared/contracts/categorize';
import { payeeMatcher } from '@shared/domain/payee-rule-match';
import { withTransaction, type Queryable } from '../core/db';
import { HttpError } from '../core/validate';
import {
  NEEDS_CATEGORY_FROM,
  NEEDS_CATEGORY_WHERE_IGNORING_CATEGORY,
  matcherRowIds,
  mergePayees,
  undoPayeeMerge,
  addRenameRule,
  categoryAssignability,
  clearTransferHints,
  listBankTexts,
  loadRenameRules,
  lockBudgetImportWrites,
  lockPayeeAnswer,
  ROW_METADATA_SQL,
  setRowPayees,
  upsertPayee,
  writePayeeAnswer,
} from '../budget';

const eligible = `${NEEDS_CATEGORY_WHERE_IGNORING_CATEGORY}
  and t.transfer_transaction_id is null and t.transfer_account_id is null
  and p.transfer_account_id is null and p.transfer_rule is null and not coalesce(p.deleted,false)`;
const label = "coalesce(nullif(p.name,''),nullif(t.import_payee_name,''))";

export async function waitingGroups(db: Queryable, budgetId: string) {
  const result = await db.query<{
    name: string;
    id: string | null;
    count: number;
    total: number;
    default_category_id: string | null;
  }>(
    `select t.payee_id id, ${label} as name, count(*)::int as count, sum(t.amount)::float8 total, max(p.default_category_id) default_category_id
     ${NEEDS_CATEGORY_FROM} ${eligible} and t.category_id is null and ${label} is not null
     group by t.payee_id, ${label} order by count(*) desc, ${label}, t.payee_id`,
    [budgetId, await matcherRowIds(db, budgetId)],
  );
  return result.rows;
}

interface Candidate {
  id: string;
  payee: string;
  payee_id: string | null;
  category: string | null;
  category_id: string | null;
  date: string;
  account: string;
  amount: number;
  metadata: unknown;
  memo: string | null;
  default_category_id: string | null;
}
export async function candidates(db: Queryable, budgetId: string, include: boolean, lock = false) {
  const result = await db.query<Candidate>(
    `select t.id, t.payee_id, ${label} payee, p.default_category_id, c.name category, t.category_id,
       t.memo,t.date::text as date,a.name account,t.amount::float8 amount,${ROW_METADATA_SQL} metadata
     ${NEEDS_CATEGORY_FROM}
     left join connection_transactions cs on cs.transaction_id=t.id and cs.budget_id=t.budget_id
     left join categories c on c.id=t.category_id and c.budget_id=t.budget_id
     ${eligible} and ($3::boolean or t.category_id is null) and ${label} is not null
     order by t.date desc,t.id ${lock ? 'for update of t' : ''}`,
    [budgetId, await matcherRowIds(db, budgetId), include],
  );
  const texts = await listBankTexts(
    db,
    budgetId,
    result.rows.map((r) => r.id),
  );
  return result.rows.map((r) => ({ ...r, text: texts.get(r.id) ?? r.payee }));
}

async function snapshot(db: Queryable, budgetId: string, lock: boolean) {
  const existing = (await loadRenameRules(db, budgetId)).filter((r) => !r.dead);
  const payments = await candidates(db, budgetId, true, lock);
  return { existing, payments };
}
export async function groupPreview(
  db: Queryable,
  draft: GroupDraft,
  lock = false,
  source?: Awaited<ReturnType<typeof snapshot>>,
) {
  const { budget_id: budgetId, rules, name } = draft;
  const { existing, payments } = source ?? (await snapshot(db, budgetId, lock));
  const matches = payeeMatcher(rules);
  const combined = payeeMatcher([
    ...existing.map((x) => {
      const edit = rules.find(
        (r) => x.replacement === name && x.match_type === r.match_type && x.condition === r.condition,
      );
      return edit?.weight === undefined ? x : { ...x, weight: edit.weight };
    }),
    ...rules,
  ]);
  const rows = [];
  let excluded = 0;
  const target = await db.query<{ default_category_id: string | null }>(
    'select default_category_id from payees where budget_id=$1 and name=$2 and not deleted',
    [budgetId, name],
  );
  const defaults = new Set<string>();
  if (target.rows[0]?.default_category_id) defaults.add(target.rows[0].default_category_id);
  const ownGroup = rules.length === 1 && rules[0].match_type === 'is' && rules[0].condition === name;
  for (const row of payments) {
    // After a merge the bank description still belongs to the original alias.
    const resolved = ownGroup && row.payee === name;
    if (!resolved && !matches(row)) continue;
    const winner = combined(row);
    if (!resolved && (!winner || ('replacement' in winner && winner.replacement !== name))) continue;
    if (!draft.include_categorized && row.category_id) {
      excluded++;
      continue;
    }
    if (row.default_category_id) defaults.add(row.default_category_id);
    rows.push(row);
  }
  const revision = createHash('sha256')
    .update(JSON.stringify([groupDraft.parse(draft), rows, existing, [...defaults]]))
    .digest('hex');
  return { rows, excluded, revision, defaults: [...defaults] };
}

type Preview = Awaited<ReturnType<typeof groupPreview>>;
async function assignGroup(
  db: PoolClient,
  draft: GroupApply | (GroupDraft & { revision: string; category_id: null }),
  preview: Preview,
  resolveDefault?: string,
) {
  const { budget_id: b, category_id: category, revision } = draft;
  if (!preview.rows.length || preview.revision !== revision)
    throw new HttpError(409, 'Preview changed. Refresh and review again.');
  if (category && (await categoryAssignability(db, category, b)) !== 'ok') throw new HttpError(400, 'Invalid category');
  const target = await upsertPayee(db, b, draft.name);
  if (!target) throw new HttpError(400, 'Missing payee');
  const before = await lockPayeeAnswer(db, target, b);
  if (!before || before.transfer_account_id || before.transfer_rule) throw new HttpError(409, 'Unavailable payee');
  const existing = await loadRenameRules(db, b);
  const changedWeights = [];
  const added = [];
  for (const r of draft.rules) {
    const same = existing.find(
      (x) => x.payee_id === target && x.match_type === r.match_type && x.condition === r.condition,
    );
    if (same) {
      if (r.weight !== undefined && r.weight !== (same.weight ?? 0)) {
        const updated = await db.query(
          'update payee_renaming_rules set weight=$4 where budget_id=$1 and id=$2 and weight=$3 and payee_id=$5',
          [b, same.id, same.weight ?? 0, r.weight, target],
        );
        if (!updated.rowCount) throw new HttpError(409, 'Rule changed');
        changedWeights.push({ id: same.id, from: same.weight ?? 0, to: r.weight });
      }
      continue;
    }
    const rule = await addRenameRule(db, b, target, r.match_type, r.condition, r.weight);
    added.push({ id: rule.id, condition: r.condition, match_type: r.match_type, weight: r.weight ?? 0 });
  }
  if (category) await writePayeeAnswer(db, target, b, { kind: 'category', category_id: category });
  const ids = preview.rows.map((r) => r.id);
  // Retire only complete aliases. A partial match must leave the original payee
  // and its standing rules available to every other payment.
  const aliases = draft.rules.filter((r) => r.match_type === 'is').map((r) => r.condition);
  const complete = await db.query<{ id: string }>(
    `
    select p.id from payees p where p.budget_id=$1 and p.id<>$2 and p.id=any($3::text[])
      and p.name=any($4::text[]) and not p.deleted
      and not exists(select 1 from transactions t where t.budget_id=$1 and t.payee_id=p.id and not(t.id=any($5::text[])))
      and not exists(select 1 from payee_renaming_rules r where r.budget_id=$1 and r.payee_id=p.id)
      order by p.id for update`,
    [b, target, preview.rows.map((r) => r.payee_id), aliases, ids],
  );
  const mergeId = complete.rows.length
    ? (await mergePayees(db, b, { targetId: target, sourceIds: complete.rows.map((r) => r.id) })).merge_id
    : null;
  await setRowPayees(
    db,
    b,
    ids.map((id) => ({ id, payeeId: target })),
  );
  if (category)
    await db.query('update transactions set category_id=$3 where budget_id=$1 and id=any($2::text[])', [
      b,
      ids,
      category,
    ]);
  if (resolveDefault) {
    if ((await categoryAssignability(db, resolveDefault, b)) !== 'ok') throw new HttpError(400, 'Invalid default');
    await writePayeeAnswer(db, target, b, { kind: 'category', category_id: resolveDefault });
  } else if (!category && preview.defaults.length === 1 && !before.default_category_id)
    await writePayeeAnswer(db, target, b, { kind: 'category', category_id: preview.defaults[0] });
  await clearTransferHints(db, b, ids);
  return {
    target,
    category,
    expectedDefault: category ?? resolveDefault ?? preview.defaults[0] ?? null,
    before,
    added,
    changedWeights,
    mergeId,
    rows: preview.rows.map(({ id, payee_id, category_id }) => ({ id, payee_id, category_id })),
  };
}

type Assignment = Awaited<ReturnType<typeof assignGroup>>;
type CategoryChange = { category: string; rows: Assignment['rows']; learned: string[] };
type Receipt = { changes: Assignment[]; classification?: CategoryChange };

async function recordStep(pool: Pool, runId: string, b: string, write: (db: PoolClient) => Promise<Receipt>) {
  return withTransaction(pool, async (db) => {
    await lockBudgetImportWrites(db, [b], 'exclusive');
    const previous = await db.query('select receipt from payee_group_steps where budget_id=$1 and run_id=$2', [
      b,
      runId,
    ]);
    if (previous.rowCount) return (previous.rows[0].receipt.count ?? previous.rows[0].receipt.rows.length) as number;
    const result = await write(db);
    const count = result.classification?.rows.length ?? result.changes.reduce((n, c) => n + c.rows.length, 0);
    await db.query('insert into payee_group_steps(budget_id,run_id,receipt) values ($1,$2,$3)', [
      b,
      runId,
      { ...result, count },
    ]);
    return count;
  });
}

export function applyGroup(pool: Pool, runId: string, draft: GroupApply) {
  const b = draft.budget_id;
  return recordStep(pool, runId, b, async (db) => {
    const view = await groupPreview(db, draft, true);
    if (!draft.category_only) return { changes: [await assignGroup(db, draft, view)] };
    if (!view.rows.length || view.revision !== draft.revision) throw new HttpError(409, 'Preview changed');
    const category = draft.category_id;
    if ((await categoryAssignability(db, category, b)) !== 'ok') throw new HttpError(400, 'Invalid category');
    const rows = view.rows.map(({ id, payee_id, category_id }) => ({ id, payee_id, category_id }));
    const ids = rows.map((r) => r.id);
    await db.query('update transactions set category_id=$3 where budget_id=$1 and id=any($2::text[])', [
      b,
      ids,
      category,
    ]);
    // Learn only the first explicit category. A subset must not teach a rule for the rest of its payee.
    const learned = await db.query<{ id: string }>(
      `update payees p set default_category_id=$3
      where p.budget_id=$1 and p.id=any($2::text[]) and p.default_category_id is null
      and not p.deleted and p.transfer_account_id is null and p.transfer_rule is null
      and not exists(select 1 from transactions t where t.budget_id=$1 and t.payee_id=p.id
      and not t.deleted and t.category_id is null and not t.upcoming and t.amount<=0)
      returning p.id`,
      [b, view.rows.filter((r) => r.amount <= 0).map((r) => r.payee_id), category],
    );
    await clearTransferHints(db, b, ids);
    return { changes: [], classification: { category, rows, learned: learned.rows.map((r) => r.id) } };
  });
}

export function applyMerges(pool: Pool, runId: string, b: string, items: MergeItem[]) {
  return recordStep(pool, runId, b, async (db) => {
    const source = await snapshot(db, b, true);
    const used = new Set<string>();
    const planned = [];
    for (const item of items) {
      const { members, revision, resolve_default, ...fields } = item;
      const draft = { ...fields, budget_id: b };
      const view = await groupPreview(db, draft, true, source);
      const names = new Set(view.rows.map((row) => row.payee));
      const touched = new Set([...names, item.name].map((n) => n.toLowerCase()));
      if (
        !view.rows.length ||
        (view.defaults.length > 1 && !(revision && resolve_default)) ||
        [...touched].some((n) => used.has(n)) ||
        (!revision && (names.size < 2 || names.size !== new Set(members).size || members.some((n) => !names.has(n))))
      )
        throw new HttpError(409, 'Overlapping or outdated payee groups');
      for (const n of touched) used.add(n);
      planned.push({
        draft: { ...draft, revision: revision ?? view.revision, category_id: null },
        view,
        resolveDefault: view.defaults.length > 1 ? resolve_default : undefined,
      });
    }
    const changes: Assignment[] = [];
    for (const { draft, view, resolveDefault } of planned)
      changes.push(await assignGroup(db, draft, view, resolveDefault));
    return { changes };
  });
}

export function replayWeight(pool: Pool, b: string, ruleId: string) {
  return withTransaction(pool, async (db) => {
    await lockBudgetImportWrites(db, [b], 'exclusive');
    const rules = (await loadRenameRules(db, b)).filter((r) => !r.dead);
    const changed = rules.find((r) => r.id === ruleId);
    if (!changed) return 0;
    const affected = payeeMatcher([changed]);
    const winner = payeeMatcher(rules);
    const matches = [];
    for (const row of await candidates(db, b, false, true)) {
      if (!affected(row)) continue;
      const hit = winner(row);
      if (hit && !hit.transfer_account_id) matches.push({ id: row.id, payeeId: hit.payee_id });
    }
    await setRowPayees(db, b, matches);
    const ids = matches.map((r) => r.id);
    await db.query(
      `update transactions t set category_id=p.default_category_id from payees p
    join categories c on c.id=p.default_category_id and c.budget_id=p.budget_id and not c.deleted
    where t.id=any($2::text[]) and t.budget_id=$1 and p.budget_id=$1 and p.id=t.payee_id and t.category_id is null
    and not p.deleted and p.transfer_rule is null`,
      [b, ids],
    );
    return ids.length;
  });
}

/** A receipt is scoped to its creating budget. Never undo a later payee or category change. */
export function undoGroup(pool: Pool, b: string, runId: string) {
  return withTransaction(pool, async (db) => {
    await lockBudgetImportWrites(db, [b], 'exclusive');
    const step = await db.query<{ receipt: Assignment | Receipt }>(
      'select receipt from payee_group_steps where budget_id=$1 and run_id=$2 for update',
      [b, runId],
    );
    const receipt = step.rows[0]?.receipt;
    if (!receipt) throw new HttpError(404, 'Group step unavailable');
    let restored = 0;
    if ('changes' in receipt) {
      if (receipt.classification) {
        const { category, rows, learned } = receipt.classification;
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
        restored = rows.length;
      }
      for (const step of receipt.changes.reverse()) restored += await restoreAssignment(db, b, step);
    } else restored = await restoreAssignment(db, b, receipt);
    await db.query('delete from payee_group_steps where budget_id=$1 and run_id=$2', [b, runId]);
    return { restored };
  });
}
async function restoreAssignment(db: PoolClient, b: string, receipt: Assignment) {
  const { target, before, added, category, rows } = receipt;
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
  if (receipt.mergeId) {
    if (restore.length !== rows.length) throw new HttpError(409, 'Payments changed');
    const undone = await undoPayeeMerge(db, b, receipt.mergeId);
    if (undone.skipped.length) throw new HttpError(409, 'Merge changed');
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
  return restore.length;
}
