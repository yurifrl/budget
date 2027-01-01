import { createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import {
  groupDraft,
  groupSuggestion,
  type GroupApply,
  type GroupClassification,
  type GroupDraft,
  type GroupSelection,
  type GroupSuggestion,
  type MergeItem,
} from '@shared/contracts/categorize';
import type { BankFields } from '@shared/domain/field-rule';
import { payeeMatcher, payeeRuleKey, suggestionScope } from '@shared/domain/payee-rule-match';
import { withTransaction, type Queryable } from '../core/db';
import { HttpError } from '../core/validate';
import {
  NEEDS_CATEGORY_FROM,
  NEEDS_CATEGORY_WHERE_IGNORING_CATEGORY,
  matcherRowIds,
  mergePayees,
  type Receipt,
  addRenameRule,
  assertRuleHeldBy,
  fieldRuleOfExpression,
  categoryAssignability,
  clearTransferHints,
  listBankTexts,
  loadRenameRules,
  withImportLock,
  findNameClash,
  lockPayeeAnswer,
  payeeNameConflict,
  readPayeeHints,
  writePayeeHints,
  type PayeeHints,
  BANK_FIELDS_JOINS,
  BANK_FIELDS_SQL,
  setRowPayees,
  upsertPayee,
  writePayeeAnswer,
} from '../budget';
import { assignableCategories } from './run-store';

const eligible = `${NEEDS_CATEGORY_WHERE_IGNORING_CATEGORY}
  and t.transfer_transaction_id is null and t.transfer_account_id is null
  and p.transfer_account_id is null and p.transfer_rule is null and not coalesce(p.deleted,false)`;
const label = "coalesce(nullif(p.name,''),nullif(t.import_payee_name,''))";

export async function storeSuggestions(
  db: Queryable,
  budgetId: string,
  suggestions: GroupSuggestion[],
  selections?: GroupSelection[],
  payeeNames?: string[],
) {
  if (payeeNames) {
    // A request for specific payees supersedes only proposals for those names.
    await db.query(
      `insert into payee_review (budget_id, merges) values ($1, $2::jsonb)
       on conflict (budget_id) do update set merges=excluded.merges || coalesce((
         select jsonb_agg(item order by n) from jsonb_array_elements(payee_review.merges) with ordinality as prior(item,n)
          where not (item->'members' ?| $3::text[]) and not (item->>'name' = any($3::text[]))
       ),'[]'::jsonb)`,
      [budgetId, JSON.stringify(suggestions), payeeNames],
    );
    return;
  }
  if (!selections) {
    await db.query(
      `insert into payee_review (budget_id, merges) values ($1, $2::jsonb)
       on conflict (budget_id) do update set merges=excluded.merges`,
      [budgetId, JSON.stringify(suggestions)],
    );
    return;
  }
  // A filtered request replaces just those hints, including abstentions.
  const byName = Object.fromEntries(suggestions.map((s) => [s.name, s]));
  await db.query(
    `insert into payee_review (budget_id, categories) values ($1, $2::jsonb)
     on conflict (budget_id) do update set categories=(payee_review.categories - $3::text[]) || excluded.categories`,
    [budgetId, JSON.stringify(byName), selections.map((s) => s.name)],
  );
}

export async function readSuggestions(db: Queryable, budgetId: string) {
  const { rows } = await db.query<{ merges: unknown[]; categories: Record<string, unknown> }>(
    'select merges,categories from payee_review where budget_id=$1',
    [budgetId],
  );
  const review = rows[0];
  if (!review) return;
  return {
    suggestions: groupSuggestion.array().parse(review.merges),
    category_suggestions: groupSuggestion.array().parse(Object.values(review.categories)),
  };
}

export async function waitingGroups(db: Queryable, budgetId: string) {
  const result = await db.query<{
    name: string;
    id: string | null;
    count: number;
    pending_count: number;
    total: number;
    last_date: string;
    assigned_category_id: string | null;
    default_category_id: string | null;
    source: 'auto' | 'jev' | 'user';
    aliases: string[];
  }>(
    `select t.payee_id id, ${label} as name, count(*)::int as count, sum(t.amount)::float8 total,
       (count(*) filter (where t.category_id is null))::int as pending_count, max(t.date)::text as last_date,
       case when count(t.category_id)=count(*) and min(t.category_id)=max(t.category_id)
         then min(t.category_id) end as assigned_category_id,
       max(p.default_category_id) default_category_id,
       coalesce(max(p.group_source),'auto') as source,
       array(select r.condition from payee_renaming_rules r
         where r.budget_id=$1 and r.payee_id=t.payee_id and r.match_type='is' order by r.seq) as aliases
     ${NEEDS_CATEGORY_FROM} ${eligible} and (t.category_id is null or p.group_source is null) and ${label} is not null
     group by t.payee_id, ${label} order by count(*) desc, ${label}, t.payee_id`,
    [budgetId, await matcherRowIds(db, budgetId)],
  );
  return result.rows;
}

interface Candidate {
  consolidated_source: 'user' | 'jev' | null;
  id: string;
  payee: string;
  payee_id: string | null;
  category: string | null;
  category_id: string | null;
  date: string;
  account: string;
  amount: number;
  bank_fields: BankFields;
  memo: string | null;
  default_category_id: string | null;
}
export async function candidates(db: Queryable, budgetId: string, include: boolean, lock = false, names?: string[]) {
  const result = await db.query<Candidate>(
    `select t.id, t.payee_id, ${label} payee, p.default_category_id, p.group_source consolidated_source, c.name category, t.category_id,
       t.memo,t.date::text as date,a.name account,t.amount::float8 amount,
       ${BANK_FIELDS_SQL} bank_fields
     ${NEEDS_CATEGORY_FROM}
     left join connection_transactions cs on cs.transaction_id=t.id and cs.budget_id=t.budget_id${BANK_FIELDS_JOINS}
     left join categories c on c.id=t.category_id and c.budget_id=t.budget_id
     ${eligible} and ($3::boolean or t.category_id is null) and ${label} is not null
     and ($4::text[] is null or ${label} = any($4::text[]))
     order by t.date desc,t.id ${lock ? 'for update of t' : ''}`,
    [budgetId, await matcherRowIds(db, budgetId), include, names ?? null],
  );
  const texts = await listBankTexts(
    db,
    budgetId,
    result.rows.map((r) => r.id),
  );
  return result.rows.map((r) => ({ ...r, text: texts.get(r.id) ?? r.payee }));
}

export async function groupSnapshot(db: Queryable, budgetId: string, lock: boolean, include = true) {
  const existing = (await loadRenameRules(db, budgetId)).filter((r) => !r.dead);
  const payments = await candidates(db, budgetId, include, lock);
  return { existing, payments };
}
type Snapshot = Awaited<ReturnType<typeof groupSnapshot>>;

/** Previews and Jev category evidence use the same winning rules. */
/**
 * An app from before field rules sends a payee's rules back as the expressions it was given: read them as the field rules they
 * stand for, so the rule is found among the stored ones instead of being added again. One that stands for none stays as it is: only
 * one the payee already has is accepted.
 */
export async function withFieldRules<T extends Pick<GroupDraft, 'budget_id' | 'rules'>>(db: Queryable, draft: T): Promise<T> {
  const rules: GroupDraft['rules'] = [];
  for (const rule of draft.rules) {
    const condition = rule.match_type === 'metadata' ? await fieldRuleOfExpression(db, draft.budget_id, rule.condition) : null;
    rules.push(condition === null ? rule : { ...rule, match_type: 'field', condition });
  }
  return { ...draft, rules };
}

export function groupMatches(draft: GroupSelection, { existing, payments }: Snapshot) {
  const { name, rules } = draft;
  const matches = payeeMatcher(rules);
  const edits = new Map(rules.map((r) => [payeeRuleKey(r), r]));
  const combined = payeeMatcher([
    ...existing.map((x) => {
      const edit = x.replacement === name ? edits.get(payeeRuleKey(x)) : undefined;
      return edit?.weight === undefined ? x : { ...x, weight: edit.weight };
    }),
    ...rules,
  ]);
  const rows = [];
  let excluded = 0;
  const ownGroup = rules.length === 1 && rules[0].match_type === 'is' && rules[0].condition === name;
  const identities = draft.payee_names && new Set(draft.payee_names);
  for (const row of payments) {
    // After a merge the bank description still belongs to the original alias.
    if (identities && !identities.has(row.payee)) continue;
    const resolved = !!identities || (ownGroup && row.payee === name);
    if (!resolved) {
      if (!matches(row)) continue;
      const winner = combined(row);
      if (!winner || ('replacement' in winner && winner.replacement !== name)) continue;
    }
    if (!draft.include_categorized && row.category_id) {
      excluded++;
      continue;
    }
    rows.push(row);
  }
  return { rows, excluded };
}

export async function groupPreview(db: Queryable, draft: GroupDraft, lock = false, source?: Snapshot) {
  const { budget_id: budgetId, name } = draft;
  const snapshot = source ?? (await groupSnapshot(db, budgetId, lock));
  const { existing } = snapshot;
  const { rows, excluded } = groupMatches(draft, snapshot);
  const target = await db.query<{ id: string; default_category_id: string | null }>(
    'select id,default_category_id from payees where budget_id=$1 and name=$2 and not deleted',
    [budgetId, name],
  );
  const defaults = new Set<string>();
  if (target.rows[0]?.default_category_id) defaults.add(target.rows[0].default_category_id);
  for (const row of rows) if (row.default_category_id) defaults.add(row.default_category_id);
  const revision = createHash('sha256')
    .update(JSON.stringify([groupDraft.parse(draft), rows, existing, [...defaults]]))
    .digest('hex');
  return { rows, excluded, revision, defaults: [...defaults], targetId: target.rows[0]?.id };
}

type Preview = Awaited<ReturnType<typeof groupPreview>>;

/** The id of a payee that did not exist before, or nothing when the name is taken. */
async function insertNewPayee(db: PoolClient, b: string, name: string) {
  const { rows } = await db.query<{ id: string }>(
    'insert into payees (budget_id,name) values ($1,$2) on conflict (budget_id,name) do nothing returning id',
    [b, name],
  );
  return rows[0]?.id;
}

async function assignGroup(
  db: PoolClient,
  draft: GroupApply | (GroupDraft & { revision: string; category_id: null }),
  preview: Preview,
  resolveDefault?: string,
  source: MergeItem['source'] = 'user',
  unique = false,
) {
  const { budget_id: b, category_id: category, revision } = draft;
  if (!preview.rows.length || preview.revision !== revision)
    throw new HttpError(409, 'Preview changed. Refresh and review again.');
  if (category && (await categoryAssignability(db, category, b)) !== 'ok') throw new HttpError(400, 'Invalid category');
  const ids = preview.rows.map((r) => r.id);
  // Retire only complete aliases. A partial match leaves the original identity
  // and standing rules available for its other payments.
  const aliases =
    draft.payee_names ??
    (source === 'jev'
      ? [...new Set(preview.rows.map((r) => r.payee))]
      : draft.rules.filter((r) => r.match_type === 'is').map((r) => r.condition));
  const complete = await db.query<{ id: string }>(
    `select p.id from payees p where p.budget_id=$1 and p.id=any($2::text[])
      and lower(p.name) in (select lower(alias) from unnest($3::text[]) alias) and not p.deleted
      and not exists(select 1 from transactions t where t.budget_id=$1 and t.payee_id=p.id and not(t.id=any($4::text[])))
      and ($5::boolean or not exists(select 1 from payee_renaming_rules r where r.budget_id=$1 and r.payee_id=p.id))
      order by p.id for update`,
    [b, preview.rows.map((r) => r.payee_id), aliases, ids, !!draft.payee_names],
  );
  // Reuse a complete member for a new name. Its original name is then also
  // part of the undo record and an undo cannot leave an empty extra payee.
  const known = preview.targetId ?? (complete.rows.length > 1 ? complete.rows[0].id : undefined);
  const inserted = known ? undefined : await insertNewPayee(db, b, draft.name);
  // Creating a payee elsewhere takes no import lock: one made since the check still counts as taken.
  if (!known && !inserted && unique) throw payeeNameConflict({ name: draft.name, deleted: false, transfer: false });
  const target = known ?? inserted ?? (await upsertPayee(db, b, draft.name));
  if (!target) throw new HttpError(400, 'Missing payee');
  const before = await lockPayeeAnswer(db, target, b);
  if (!before || before.transfer_account_id || before.transfer_rule) throw new HttpError(409, 'Unavailable payee');
  const existing = await loadRenameRules(db, b);
  const sources = complete.rows.filter((p) => p.id !== target);
  const moving = new Set(sources.map((p) => p.id));
  // The consolidation ledger moves these rules with their weights and puts
  // them back on undo. Creating the same rule first would violate uniqueness.
  const movingRules = new Set(existing.filter((r) => moving.has(r.payee_id)).map(payeeRuleKey));
  const changedWeights = [];
  const added = [];
  const targetRules = new Map(existing.filter((r) => r.payee_id === target).map((r) => [payeeRuleKey(r), r]));
  const distinct = new Map(draft.rules.map((r) => [payeeRuleKey(r), r]));
  for (const [key, r] of distinct) {
    if (movingRules.has(key)) continue;
    const same = targetRules.get(key);
    if (same) {
      if (!draft.payee_names && r.weight !== undefined && r.weight !== (same.weight ?? 0)) {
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
    added.push({ id: rule.id, condition: rule.condition, match_type: rule.match_type, weight: r.weight ?? 0 });
  }
  // Capture the explicit choice in both the consolidation ledger and the receipt.
  if (resolveDefault && (await categoryAssignability(db, resolveDefault, b)) !== 'ok')
    throw new HttpError(400, 'Invalid default');
  const expectedDefault = category ?? resolveDefault ?? preview.defaults[0] ?? null;
  if (expectedDefault && before.default_category_id !== expectedDefault)
    await writePayeeAnswer(db, target, b, { kind: 'category', category_id: expectedDefault });
  const mergeId = sources.length
    ? (await mergePayees(db, b, { targetId: target, name: draft.name, sourceIds: sources.map((r) => r.id), source }))
        .merge_id
    : null;
  if (!mergeId) await db.query('update payees set group_source=$3 where budget_id=$1 and id=$2', [b, target, source]);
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
  await clearTransferHints(db, b, ids);
  return {
    target,
    created: !!inserted,
    category,
    expectedDefault,
    before,
    added,
    changedWeights,
    mergeId,
    rows: preview.rows.map(({ id, payee_id, category_id }) => ({ id, payee_id, category_id })),
  };
}

export { undoGroup } from '../budget';

/** A job waits for a sync as long as another sync does (its activity heartbeats meanwhile), then it is retried. */
const JOB_LOCK_TIMEOUT = '5min';

async function recordStep(pool: Pool, runId: string, b: string, write: (db: PoolClient) => Promise<Receipt>) {
  return withImportLock(pool, b, async (db) => {
    const previous = await db.query('select receipt from payee_group_steps where budget_id=$1 and run_id=$2', [
      b,
      runId,
    ]);
    if (previous.rowCount) return (previous.rows[0].receipt.count ?? previous.rows[0].receipt.rows.length) as number;
    const result = await write(db);
    const steps = [...result.changes, ...(result.classifications ?? [])];
    const count = new Set(steps.flatMap((c) => c.rows.map((row) => row.id))).size;
    await db.query('insert into payee_group_steps(budget_id,run_id,receipt) values ($1,$2,$3)', [
      b,
      runId,
      { ...result, count },
    ]);
    const linked = result.changes.flatMap((step) => (step.mergeId ? [step.mergeId] : []));
    if (linked.length)
      await db.query('update payee_merges set group_run_id=$3 where budget_id=$1 and id=any($2::text[])', [
        b,
        linked,
        runId,
      ]);
    return count;
  }, JOB_LOCK_TIMEOUT);
}

export function applyGroup(pool: Pool, runId: string, sent: GroupApply) {
  const b = sent.budget_id;
  return recordStep(pool, runId, b, async (db) => {
    const draft = await withFieldRules(db, sent);
    const view = await groupPreview(db, draft, true);
    if (!draft.category_only) return { changes: [await assignGroup(db, draft, view)] };
    if (!view.rows.length || view.revision !== draft.revision) throw new HttpError(409, 'Preview changed');
    const category = draft.category_id;
    if ((await categoryAssignability(db, category, b)) !== 'ok') throw new HttpError(400, 'Invalid category');
    return { changes: [], classifications: [await classify(db, b, category, view.rows)] };
  });
}

async function classify(db: PoolClient, b: string, category: string, payments: Preview['rows']) {
  const rows = payments.map(({ id, payee_id, category_id }) => ({ id, payee_id, category_id }));
  const ids = rows.map((r) => r.id);
  await db.query('update transactions set category_id=$3 where budget_id=$1 and id=any($2::text[])', [b, ids, category]);
  // Learn only the first explicit category. A subset must not teach a rule for the rest of its payee.
  const learned = await db.query<{ id: string }>(
    `update payees p set default_category_id=$3
      where p.budget_id=$1 and p.id=any($2::text[]) and p.default_category_id is null
      and not p.deleted and p.transfer_account_id is null and p.transfer_rule is null
      and not exists(select 1 from transactions t where t.budget_id=$1 and t.payee_id=p.id
      and not t.deleted and t.category_id is null and not t.upcoming and t.amount<=0)
      returning p.id`,
    [b, payments.filter((r) => r.amount <= 0).map((r) => r.payee_id), category],
  );
  await clearTransferHints(db, b, ids);
  return { category, rows, learned: learned.rows.map((r) => r.id) };
}

export async function checkClassifications(db: Queryable, b: string, items: GroupClassification[]) {
  const allowed = new Set((await assignableCategories(db, b, 100000)).map((category) => category.id));
  if (items.some((item) => !allowed.has(item.category_id))) throw new HttpError(400, 'Invalid category');
}

// Like groupMatches with payee_names, only current identities count. Never
// expand a proposal's rules to unrelated payees, or reclassify its history.
export async function classificationPlan(db: Queryable, b: string, items: GroupClassification[], lock = false) {
  await checkClassifications(db, b, items);
  const owners = new Map<string, number>();
  for (const [index, item] of items.entries()) {
    for (const name of item.payee_names) {
      if (owners.has(name)) throw new HttpError(409, 'Overlapping payee groups');
      owners.set(name, index);
    }
  }
  const payments = await candidates(db, b, false, lock, [...owners.keys()]);
  const counts = items.map(() => 0);
  const byCategory = new Map<string, Preview['rows']>();
  for (const payment of payments) {
    const index = owners.get(payment.payee)!;
    counts[index]++;
    const category = items[index].category_id;
    const rows = byCategory.get(category) ?? [];
    rows.push(payment);
    byCategory.set(category, rows);
  }
  if (items.some((item, i) => item.expected_count !== counts[i]))
    throw new HttpError(409, 'Preview changed. Refresh and review again.');
  const revision = createHash('sha256').update(JSON.stringify([b, items, payments])).digest('hex');
  return { revision, byCategory };
}

export function applyClassifications(pool: Pool, runId: string, b: string, items: GroupClassification[], revision: string) {
  return recordStep(pool, runId, b, async (db) => {
    const plan = await classificationPlan(db, b, items, true);
    if (plan.revision !== revision) throw new HttpError(409, 'Preview changed. Refresh and review again.');
    const classifications = [];
    for (const [category, rows] of plan.byCategory) classifications.push(await classify(db, b, category, rows));
    return { changes: [], classifications };
  });
}

/** Conflicts a person can solve, found before a job starts so the answer names the payee.
 * Names are unique: a creation never joins an unrelated payee, and two never share a name.
 * Keeping the name of one of its own members is fine. A rule belongs to one payee. */
export async function checkMerges(db: Queryable, b: string, items: MergeItem[]) {
  const names = new Set<string>();
  for (const { name, members, rules, unique_name: unique } of items) {
    if (names.has(name.toLowerCase())) throw payeeNameConflict({ name, deleted: false, transfer: false });
    names.add(name.toLowerCase());
    if (unique && !members.includes(name)) {
      const own = await db.query<{ id: string }>(
        'select id from payees where budget_id=$1 and name=any($2::text[]) and not deleted',
        [b, members],
      );
      const clash = await findNameClash(db, b, name, own.rows.map((p) => p.id));
      if (clash) throw payeeNameConflict(clash);
    }
    for (const rule of (await withFieldRules(db, { budget_id: b, rules })).rules)
      if (rule.match_type !== 'metadata') await assertRuleHeldBy(db, b, rule.match_type, rule.condition, [...members, name]);
  }
}

const pick = (hints: PayeeHints, names: string[]): PayeeHints =>
  Object.fromEntries(names.map((name) => [name, hints[name] ?? null]));

/** A category Jev suggested for a selection, as a suggestion for the payee it became. */
function hintFor(name: string, hint: GroupSuggestion): GroupSuggestion {
  return { ...hint, name, rules: [{ condition: name, match_type: 'is', weight: 0 }], payee_names: [name], members: [name] };
}

export function applyMerges(pool: Pool, runId: string, b: string, items: MergeItem[]) {
  return recordStep(pool, runId, b, async (db) => {
    await checkMerges(db, b, items);
    const source = await groupSnapshot(db, b, true);
    const hints = await readPayeeHints(db, b);
    const suggested = new Map(
      groupSuggestion.array().parse(Object.values(hints)).filter((h) => h.category_id).map((h) => [suggestionScope(h), h]),
    );
    const used = new Set<string>();
    const planned = [];
    for (const item of items) {
      const { members, revision, resolve_default, source: origin, unique_name: unique, category_id: category, recategorize, ...fields } = item;
      const draft = await withFieldRules(db, { ...fields, budget_id: b });
      const view = await groupPreview(db, draft, true, source);
      const names = new Set(view.rows.map((row) => row.payee));
      const touched = new Set([...names, item.name].map((n) => n.toLowerCase()));
      if (
        !view.rows.length ||
        (view.defaults.length > 1 && !(revision && resolve_default)) ||
        [...touched].some((n) => used.has(n)) ||
        (!revision && (names.size !== new Set(members).size || members.some((n) => !names.has(n))))
      )
        throw new HttpError(409, 'Overlapping or outdated payee groups');
      for (const n of touched) used.add(n);
      planned.push({
        draft: { ...draft, revision: revision ?? view.revision, category_id: null },
        view,
        resolveDefault: view.defaults.length > 1 ? resolve_default : undefined,
        origin,
        unique,
        category,
        recategorize,
        names: [...new Set([item.name, ...names])],
        hint: suggested.get(suggestionScope(item)),
      });
    }
    const changes: Receipt['changes'] = [];
    const classifications = [];
    for (const { draft, view, resolveDefault, origin, unique, category, recategorize, names, hint } of planned) {
      const change = await assignGroup(db, draft, view, resolveDefault, origin, unique);
      if (hint) await writePayeeHints(db, b, { [draft.name]: hintFor(draft.name, hint) });
      changes.push({ ...change, hints: { before: pick(hints, names), after: {} } });
      if (!category) continue;
      if ((await categoryAssignability(db, category, b)) !== 'ok') throw new HttpError(400, 'Invalid category');
      const rows = view.rows
        .filter((row) => recategorize || !row.category_id)
        .map((row) => ({ ...row, payee_id: change.target }));
      if (rows.length) classifications.push(await classify(db, b, category, rows));
    }
    // No two items share a name, so one read tells what each of them left.
    const now = await readPayeeHints(db, b);
    for (const { hints: step } of changes) if (step) step.after = pick(now, Object.keys(step.before));
    return { changes, classifications };
  });
}

export function replayWeight(pool: Pool, b: string, ruleId: string) {
  return withImportLock(pool, b, async (db) => {
    const rules = (await loadRenameRules(db, b)).filter((r) => !r.dead);
    const changed = rules.find((r) => r.id === ruleId);
    if (!changed) return 0;
    const affected = payeeMatcher([changed]);
    const winner = payeeMatcher(rules);
    const matches = [];
    const payments = await candidates(db, b, false, true);
    for (const row of payments) {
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
  }, JOB_LOCK_TIMEOUT);
}
