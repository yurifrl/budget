import { payeeRuleKey } from '@shared/domain/payee-rule-match';
import {
  groupDraft,
  groupClassification,
  type GroupClassification,
  type GroupDraft,
  type GroupSelection,
  type groupQueue,
  type previewGroup,
} from '@shared/contracts/categorize';
import type { OperationOutput } from '@shared/operation-contract';
import { ruleConditionText } from '@/domain/fieldRule';
import { selectedRows } from '@/domain/rowSelection';
export type Queue = OperationOutput<typeof groupQueue>;
export type Preview = OperationOutput<typeof previewGroup>;
export type Payment = Preview['rows'][number];
export type Rule = GroupDraft['rules'][number];
export type Draft = Pick<GroupDraft, 'name' | 'rules'> &
  Partial<Queue['suggestions'][number]> & {
    ai?: boolean;
    source?: PayeeSource;
    hasHistory?: boolean;
    aliases?: string[];
    summary?: {
      count: number;
      pending?: number;
      amount: number;
      members: string[];
      memberCounts?: Record<string, number>;
    };
    chosen?: string;
    entryIds?: string[];
    origin?: { name: string; ids: string[] };
  };
export const exact = (condition: string): Rule => ({ condition, match_type: 'is', weight: 0 });
export function appendRule(rules: Rule[], r: Rule) {
  const key = payeeRuleKey(r);
  const existing = rules.find((x) => payeeRuleKey(x) === key);
  if (!existing) return [...rules, r];
  return existing.weight === r.weight ? rules : rules.map((x) => (x === existing ? { ...x, weight: r.weight } : x));
}
export function impact(rows: Payment[], id?: string) {
  const existing = rows.filter((r) => r.category_id || r.category);
  const changes = id ? existing.filter((r) => r.category_id !== id) : [];
  return { changes, fresh: rows.length - existing.length, same: existing.length - changes.length };
}
export function mergeRows(list: [string, Draft][], groups: Queue['groups']) {
  const byName = new Map<string, Queue['groups'][number]>();
  for (const g of groups) {
    const existing = byName.get(g.name);
    byName.set(
      g.name,
      existing
        ? {
            ...g,
            last_date: [existing.last_date, g.last_date]
              .filter((date) => !!date)
              .sort()
              .at(-1),
            count: existing.count + g.count,
            pending_count: (existing.pending_count ?? existing.count) + (g.pending_count ?? g.count),
            total: (existing.total ?? 0) + (g.total ?? 0),
          }
        : g,
    );
  }
  const claimed = new Set<string>();
  const rows = list.map(([key, draft]) => {
    const members = [
      ...new Set(
        draft.summary?.members ??
          draft.members ??
          draft.rules.filter((x) => x.match_type === 'is').map((x) => x.condition),
      ),
    ];
    const sources = members.map((m) => byName.get(m)).filter((x) => x !== undefined);
    const involved = [...new Set([...members, draft.name].map((n) => n.toLowerCase()))];
    const defaults = new Set(
      [...sources, byName.get(draft.name)].map((s) => s?.default_category_id).filter((id): id is string => !!id),
    );
    const count = draft.summary?.count ?? sources.reduce((sum, g) => sum + g.count, 0);
    const pending = draft.summary
      ? (draft.summary.pending ?? count)
      : sources.reduce((sum, g) => sum + (g.pending_count ?? g.count), 0);
    const amount = draft.summary?.amount ?? sources.reduce((sum, g) => sum + (g.total ?? 0), 0);
    const complete = sources.filter(
      (g) => !draft.summary?.memberCounts || draft.summary.memberCounts[g.name] === g.count,
    );
    const ready =
      !!draft.name.trim() &&
      !involved.some((n) => claimed.has(n)) &&
      members.length > 1 &&
      complete.length === members.length &&
      defaults.size < 2 &&
      !draft.origin &&
      draft.rules.length > 0 &&
      draft.rules.every((x) => x.condition.trim());
    if (ready) for (const n of involved) claimed.add(n);
    // A consolidated member's queue count only includes pending payments.
    // A whole-payee proposal also needs its protected history for consolidation.
    const whole = (draft.payee_names?.length ?? 0) > 1 && sources.some((g) => g.source && g.source !== 'auto');
    const card = pending < count || whole ? { ...draft, hasHistory: true } : draft;
    const single = sources.length === 1 && !draft.summary ? sources[0] : undefined;
    return {
      key,
      draft: card,
      members,
      count,
      pending,
      defaults: [...defaults],
      ready,
      amount,
      complete: complete.map((g) => g.name),
      lastDate: single?.last_date,
    };
  });
  return rows.sort((a, b) => Number(b.ready) - Number(a.ready));
}

/** A rule or split preview may cover just a few payments. Only a saved
 * identity can be promoted to a full-payee selection. */
export function isSinglePayee(draft: Draft) {
  return draft.payee_names?.length === 1 && draft.payee_names[0] === draft.name;
}

export const MAX_GROUP_PAYEES = 100;

export function manualGroup(selected: ReturnType<typeof mergeRows>): Draft | undefined {
  if (selected.length < 2 || selected.length > MAX_GROUP_PAYEES || selected.some((row) => !isSinglePayee(row.draft)))
    return;
  const rules = selected.flatMap((row) => row.draft.rules).reduce(appendRule, [] as Rule[]);
  if (rules.length > 100) return;
  const members = [...new Set(selected.flatMap((row) => row.members))];
  if (members.length !== selected.length) return;
  return {
    name: selected[0].draft.name,
    source: 'user',
    rules,
    members,
    payee_names: members,
  };
}

export type PayeeSource = NonNullable<Queue['groups'][number]['source']>;
export type PayeeFilter = 'all' | PayeeSource;
export type PayeeRow = ReturnType<typeof mergeRows>[number] & { belowCategoryThreshold?: boolean };

export function isReviewDraft(key: string) {
  return key.startsWith('draft:') || key.startsWith('entry:');
}

/** The card, editor and bulk preview must agree. A conflict needs a choice. */
export function reviewCategory(draft: Draft, defaults: string[], valid: ReadonlySet<string>) {
  if (draft.chosen) return draft.chosen;
  const current = defaults.filter((id) => valid.has(id));
  if (current.length) return current.length === 1 ? current[0] : undefined;
  return draft.category_id && valid.has(draft.category_id) ? draft.category_id : undefined;
}

export function isSelectablePayee(row: PayeeRow) {
  return row.count > 0 && (row.ready || isSinglePayee(row.draft));
}

/** A range can span both sections. Proposals are confirmed independently,
 * while individual payees form a single draft. Never mix the two writes. */
export function payeeSelection(selectable: PayeeRow[], ids: ReadonlySet<string>) {
  const selected = selectedRows(selectable, ids, (row) => row.key);
  const proposals = selected.filter((row) => row.ready);
  const payees = selected.filter((row) => !row.ready);
  const mixed = proposals.length > 0 && payees.length > 0;
  const combined = proposals.length ? undefined : manualGroup(payees);
  return { selected, proposals, payees, mixed, combined };
}

export type ClassificationEntry = { key: string; name: string; label: string; item: GroupClassification };

/** Only accept the category shown on the card. Even a rule-based proposal is
 * limited to the named payees reviewed here, never new matches of its rules. */
export function selectedClassifications(rows: PayeeRow[], labels: ReadonlyMap<string, string>, busy = false) {
  const entries: ClassificationEntry[] = [];
  const pendingRows = rows.filter((row) => row.pending > 0);
  let invalidGroup = false;
  for (const { key, draft, members, pending } of pendingRows) {
    const category = draft.chosen ?? draft.category_id;
    const label = category && labels.get(category);
    if (!label) continue;
    const item = groupClassification.safeParse({
      payee_names: members,
      category_id: category,
      expected_count: pending,
    });
    if (item.success) entries.push({ key, name: draft.name, label, item: item.data });
    else invalidGroup = true;
  }
  function blockedReason() {
    if (busy) return 'batch.acceptBusy';
    if (entries.length) return;
    if (!pendingRows.length) return 'batch.noPending';
    if (!labels.size) return 'batch.noCategories';
    if (invalidGroup) return 'batch.reviewIndividually';
    if (pendingRows.some((row) => row.belowCategoryThreshold)) return 'batch.belowThreshold';
    return 'batch.noCategory';
  }
  return { entries, blocked: blockedReason() } as const;
}

export function payeeSection(row: PayeeRow) {
  if (row.ready) return 'ready';
  return row.draft.source === 'auto' ? 'auto' : 'review';
}

export function selectionKey({ name, rules, payee_names }: Pick<GroupSelection, 'name' | 'rules' | 'payee_names'>) {
  return JSON.stringify([
    name.trim(),
    rules.map((r) => [r.match_type, r.condition.trim(), r.weight ?? 0]),
    payee_names,
  ]);
}

/** Resolve ownership before search, source filtering or pagination. A hidden
 * proposal must not make its members reappear under the Auto filter. */
export function payeeRows(
  data: Queue | undefined,
  saved: Record<string, Draft>,
  dismissed: string[],
  threshold: number,
) {
  const groups = data?.groups ?? [];
  const waiting = new Map(groups.map((g) => [g.name, g]));
  const proposals = new Map<string, Draft>(Object.entries(saved));
  for (const g of data?.suggestions ?? []) {
    if (!g.members?.length || g.members.some((member) => !waiting.has(member))) continue;
    if ((g.confidence ?? 1) < threshold || dismissed.includes(g.name)) continue;
    const key = 'ai:' + g.name;
    if (!proposals.has(key))
      proposals.set(key, {
        name: g.name,
        rules: g.rules,
        members: g.members,
        payee_names: g.payee_names,
        confidence: g.confidence,
        ai: true,
        source: 'jev',
      });
  }
  const covered = new Set<string>();
  const cards = new Map<string, Draft>();
  const planned = mergeRows([...proposals], groups);
  // A manual edit takes priority over a suggestion, even if it needs review.
  planned.sort((a, b) => Number(!!a.draft.ai) - Number(!!b.draft.ai));
  for (const { key, draft, members, complete } of planned) {
    if (draft.ai && members.some((m) => covered.has(m))) continue;
    cards.set(key, draft);
    complete.forEach((m) => covered.add(m));
  }
  for (const g of groups) {
    if (covered.has(g.name)) continue;
    const key = g.id ?? 'name:' + g.name;
    if (!cards.has(key))
      cards.set(key, {
        name: g.name,
        rules: [exact(g.name)],
        payee_names: [g.name],
        members: [g.name],
        source: g.source ?? 'auto',
        aliases: g.aliases,
      });
    covered.add(g.name);
  }
  const categories = new Set(data?.categories.map((c) => c.id));
  const hints = new Map(data?.category_suggestions?.map((s) => [selectionKey(s), s]));
  // The directory also uses this queue and needs Auto history. Resolve whole
  // proposals before hiding completed cards, so mixed groups keep their scope.
  const rows: PayeeRow[] = mergeRows([...cards], groups).filter(
    ({ key, draft, pending }) => pending > 0 || isReviewDraft(key) || (!!saved[key] && !draft.members),
  );
  for (const row of rows) {
    // A saved edit may contain an old hint. Rebuild from the current queue.
    const hint = hints.get(selectionKey(row.draft));
    const suggested = hint && (hint.category_confidence ?? 0) >= threshold ? hint.category_id : undefined;
    const draft = { ...row.draft, category_id: suggested };
    const category_id = reviewCategory(draft, row.defaults, categories);
    row.belowCategoryThreshold =
      !category_id &&
      !!hint?.category_id &&
      categories.has(hint.category_id) &&
      (hint.category_confidence ?? 0) < threshold;
    const recommended = category_id && category_id === suggested && !row.defaults.includes(category_id);
    row.draft = { ...draft, category_id, category_confidence: recommended ? hint?.category_confidence : undefined };
  }
  return rows;
}

export function visiblePayees(rows: PayeeRow[], filter: PayeeFilter, search: string) {
  const query = search.trim().toLowerCase();
  return rows
    .filter(
      ({ draft, members }) =>
        (filter === 'all' || draft.source === filter) &&
        (!query ||
          [draft.name, ...members, ...(draft.aliases ?? []), ...draft.rules.map(ruleConditionText)].some((text) =>
            text.toLowerCase().includes(query),
          )),
    )
    .sort((a, b) => Number(payeeSection(a) === 'auto') - Number(payeeSection(b) === 'auto'));
}

/** Serialize only the cards actually shown. No payment evidence or selected
 * categories come from the client. The worker resolves all evidence in-budget. */
export function categorySelections(rows: PayeeRow[], limit: number) {
  const selected: GroupSelection[] = [];
  for (const { draft, pending } of rows.slice(0, limit)) {
    if (!pending) continue;
    const parsed = groupDraft.shape.rules.safeParse(draft.rules);
    const name = groupDraft.shape.name.safeParse(draft.name);
    if (name.success && parsed.success)
      selected.push({
        name: name.data,
        rules: parsed.data,
        payee_names: draft.payee_names,
        include_categorized: false,
      });
  }
  return selected;
}
