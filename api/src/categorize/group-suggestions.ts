import type { Pool } from 'pg';
import { groupSuggestion, type GroupSelection, type GroupSuggestion } from '@shared/contracts/categorize';
import { normalizeRuleText } from '@shared/domain/payees';
import { payeeRuleKey } from '@shared/domain/payee-rule-match';
import { resolveJevKey } from '../jev';
import { groupDecision } from './group-decision';
import { assignableCategories, budgetOwnerId } from './run-store';
import { groupMatches, groupSnapshot } from './group-store';
import { RUN_CONCURRENCY } from './run';
import { userBankFacts } from './store';
import { listBankRecords } from '../budget';

type Context = Parameters<typeof groupDecision>[0];
type Snapshot = Awaited<ReturnType<typeof groupSnapshot>>;
type Payments = Snapshot['payments'];

/** A word may appear after a payment processor or at the start of a longer
 * bank descriptor. These buckets are candidates only. Jev can veto any one. */
export function merchantBuckets(names: string[]) {
  const index = new Map<string, Set<string>>();
  const tokens = names.map((name) => ({
    name,
    words: normalizeRuleText(name).match(/\p{L}{3,}/gu) ?? [],
  }));
  for (const { name, words } of tokens) {
    for (const word of words) {
      const bucket = index.get(word) ?? new Set<string>();
      bucket.add(name);
      index.set(word, bucket);
    }
  }
  for (const { name, words } of tokens) {
    for (const word of words) for (let n = 4; n < word.length; n++) index.get(word.slice(0, n))?.add(name);
  }
  // Prefer a common first word to a generic suffix when both cover the same names.
  return [...index].filter(([, members]) => members.size > 1).sort((a, b) => b[1].size - a[1].size);
}

function paymentsByPayee(payments: Payments) {
  const byName = new Map<string, Payments>();
  for (const row of payments) {
    const rows = byName.get(row.payee) ?? [];
    rows.push(row);
    byName.set(row.payee, rows);
  }
  return byName;
}

async function proposeMerges(context: Context, snapshot: Snapshot, payeeNames?: string[]) {
  const requested = payeeNames && new Set(payeeNames);
  const byName = paymentsByPayee(
    snapshot.payments.filter((r) => (requested ? requested.has(r.payee) : !r.consolidated_source)),
  );
  if (requested && byName.size !== requested.size) return [];
  const buckets = merchantBuckets([...byName.keys()]);
  // A person may recognize aliases with no common word. Jev can still decline.
  if (requested && buckets[0]?.[1].size !== requested.size) buckets.unshift(['', requested]);
  const claimed = new Set<string>();
  const visited = new Set<string>();
  const suggestions: GroupSuggestion[] = [];
  const existing = new Map(snapshot.existing.map((rule) => [payeeRuleKey(rule), rule]));
  for (const [token, bucket] of buckets) {
    const members = [...bucket].filter((name) => !claimed.has(name));
    if (members.length < 2 || members.length > 100) continue;
    const signature = JSON.stringify([...members].sort());
    if (visited.has(signature)) continue;
    visited.add(signature);
    const payments = members.flatMap((name) => byName.get(name)!);
    const aliases = [...new Map(payments.map((r) => [normalizeRuleText(r.text.trim()), r.text.trim()])).values()];
    if (aliases.length > 100 || aliases.some((t) => !t || t.length > 200)) continue;
    const names = members.filter((name) => name.trim() && name.length <= 120);
    const common = token.charAt(0).toUpperCase() + token.slice(1);
    if (common && common.length <= 120 && !names.some((n) => normalizeRuleText(n) === token)) names.push(common);
    if (!names.length) continue;
    const decision = await groupDecision(
      context,
      payments,
      undefined,
      'If ALL payments belong to the same merchant, select its common merchant name. Otherwise keep separate.',
      [{ id: 'skip', label: 'Keep separate' }, ...names.map((label, i) => ({ id: String(i), label }))],
    );
    if (!decision?.categoryId || decision.categoryId === 'skip') continue;
    const name = names[Number(decision.categoryId)];
    if (!name || claimed.has(name)) continue;
    const weight = await groupDecision(
      context,
      payments,
      name,
      'Choose rule priority: general or specialized merchant.',
      [
        { id: '0', label: 'General' },
        { id: '10', label: 'Specialized' },
      ],
    );
    const rules = aliases.map((condition) => ({
      condition,
      match_type: 'is' as const,
      weight: Number(weight?.categoryId ?? 0),
    }));
    // A targeted request can consolidate a saved payee with a new alias.
    // Keep the selected payee's existing priority, including in the preview.
    const scope = requested ? members : undefined;
    let blocked = false;
    for (const rule of rules) {
      const current = existing.get(payeeRuleKey(rule));
      if (!current) continue;
      if (current.replacement !== name && !scope?.includes(current.replacement)) blocked = true;
      if (scope) rule.weight = current.weight ?? 0;
    }
    if (blocked) continue;
    // Never displace a different user rule or hide a partly covered payee.
    const matched = groupMatches({ name, rules, include_categorized: true, payee_names: scope }, snapshot).rows;
    const expected = new Set(payments.map((row) => row.id));
    if (matched.length !== expected.size || matched.some((row) => !expected.has(row.id))) continue;
    suggestions.push(
      groupSuggestion.parse({
        name,
        category_id: null,
        members,
        confidence: decision.confidence,
        rules,
        payee_names: scope,
      }),
    );
    members.forEach((member) => claimed.add(member));
    claimed.add(name);
  }
  return suggestions;
}

async function suggestCategories(
  db: Pool,
  budgetId: string,
  context: Context,
  snapshot: Snapshot,
  selections: GroupSelection[],
) {
  const categories = await assignableCategories(db, budgetId, 100000, true);
  const answers: GroupSuggestion[] = [];
  // Most requests are for a resolved payee. Index once instead of reloading the
  // whole budget and its rules for every card in a filtered list.
  const byName = paymentsByPayee(snapshot.payments);
  const work = async (selection: GroupSelection) => {
    const { name, rules, include_categorized } = selection;
    const own = rules.length === 1 && rules[0].match_type === 'is' && rules[0].condition === name;
    const names = selection.payee_names ?? (own ? [name] : undefined);
    const payments = names
      ? names.flatMap((n) => byName.get(n) ?? []).filter((row) => include_categorized || !row.category_id)
      : groupMatches(selection, snapshot).rows;
    if (!payments.length) return;
    const answer = await groupDecision(
      context,
      payments,
      name,
      'Choose the best budget category for this payee. Use the category notes as guidance for what belongs in each category.',
      categories,
    );
    if (answer?.categoryId)
      answers.push(
        groupSuggestion.parse({
          name,
          rules,
          category_id: answer.categoryId,
          category_confidence: answer.confidence,
          payee_names: selection.payee_names,
          members: [...new Set(payments.map((p) => p.payee))],
        }),
      );
  };
  for (let i = 0; i < selections.length; i += RUN_CONCURRENCY)
    await Promise.all(selections.slice(i, i + RUN_CONCURRENCY).map(work));
  return answers;
}

/** No selection means a merge-only run. A category run never proposes a merge. */
export async function suggestGroups(
  db: Pool,
  budgetId: string,
  heartbeat: () => void,
  selection?: GroupSelection | GroupSelection[],
  fetchImpl?: typeof fetch,
  payeeNames?: string[],
) {
  const owner = await budgetOwnerId(db, budgetId);
  if (!owner) throw new Error('Missing budget');
  const access = await resolveJevKey(db, owner);
  if (!access.ok) throw new Error('Jev unavailable');
  const context = { key: access.key, heartbeat, fetchImpl };
  const selections = selection && (Array.isArray(selection) ? selection : [selection]);
  const snapshot = await groupSnapshot(
    db,
    budgetId,
    false,
    !selections || selections.some((s) => s.include_categorized),
  );
  // What Jev sees of a payment: its row, and what the bank or the file said about it.
  const records = await listBankRecords(db, budgetId, snapshot.payments.map((row) => row.id));
  snapshot.payments = snapshot.payments.map((row) => {
    const record = records.get(row.id) ?? null;
    return { ...row, bank: userBankFacts(record, row.amount) ?? undefined, file: record?.file ?? undefined };
  });
  return selections
    ? suggestCategories(db, budgetId, context, snapshot, selections)
    : proposeMerges(context, snapshot, payeeNames);
}
