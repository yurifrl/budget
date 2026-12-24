import { normalizeRuleText } from '@shared/domain/payees';
import type { GroupDraft, groupQueue, previewGroup } from '@shared/contracts/categorize';
import type { OperationOutput } from '@shared/operation-contract';
export type Queue = OperationOutput<typeof groupQueue>;
export type Preview = OperationOutput<typeof previewGroup>;
export type Payment = Preview['rows'][number];
export type Rule = GroupDraft['rules'][number];
export type Draft = Pick<GroupDraft, 'name' | 'rules'> &
  Partial<Queue['suggestions'][number]> & {
    ai?: boolean;
    summary?: { count: number; amount: number; members: string[] };
    chosen?: string;
    entryIds?: string[];
    origin?: { name: string; ids: string[] };
  };
export const exact = (condition: string): Rule => ({ condition, match_type: 'is', weight: 0 });
export function appendRule(rules: Rule[], r: Rule) {
  const key = (x: Rule) => (x.match_type === 'metadata' ? x.condition.trim() : normalizeRuleText(x.condition));
  const existing = rules.find((x) => x.match_type === r.match_type && key(x) === key(r));
  if (!existing) return [...rules, r];
  return existing.weight === r.weight ? rules : rules.map((x) => (x === existing ? { ...x, weight: r.weight } : x));
}
export function impact(rows: Payment[], id?: string) {
  const existing = rows.filter((r) => r.category_id || r.category);
  const changes = id ? existing.filter((r) => r.category_id !== id) : [];
  return { changes, fresh: rows.length - existing.length, same: existing.length - changes.length };
}
export function metadataFields(data: unknown) {
  const result: { path: string; literal: string }[] = [];
  function walk(value: unknown, path: string, depth: number) {
    if (depth > 8 || result.length >= 150 || value == null) return;
    if (typeof value === 'object') {
      for (const [key, child] of Object.entries(value)) {
        const next = Array.isArray(value)
          ? '[' + key + ']'
          : /^[A-Za-z_]\w*$/.test(key)
            ? '.' + key
            : '[' + JSON.stringify(key) + ']';
        walk(child, path + next, depth + 1);
      }
    } else if (path && JSON.stringify(value).length + path.length < 490)
      result.push({ path, literal: JSON.stringify(value) });
  }
  walk(data, '', 0);
  return result;
}

export function mergeRows(list: [string, Draft][], groups: Queue['groups']) {
  const byName = new Map(groups.map((g) => [g.name.toLowerCase(), g]));
  const claimed = new Set<string>();
  const rows = list.map(([key, draft]) => {
    const members = [
      ...new Set(
        draft.summary?.members ??
          draft.members ??
          draft.rules.filter((x) => x.match_type === 'is').map((x) => x.condition),
      ),
    ];
    const sources = members.map((m) => byName.get(m.toLowerCase())).filter((x) => x !== undefined);
    const involved = [...new Set([...members, draft.name].map((n) => n.toLowerCase()))];
    const defaults = new Set(involved.map((n) => byName.get(n)?.default_category_id).filter(Boolean));
    const count = draft.summary?.count ?? sources.reduce((sum, g) => sum + g.count, 0);
    const ready =
      !!draft.name.trim() &&
      !involved.some((n) => claimed.has(n)) &&
      members.length > 1 &&
      sources.length === members.length &&
      defaults.size < 2 &&
      !draft.origin &&
      draft.rules.length > 0 &&
      draft.rules.every((x) => x.condition.trim());
    if (ready) for (const n of involved) claimed.add(n);
    return { key, draft, members, count, ready };
  });
  return rows.sort((a, b) => Number(b.ready) - Number(a.ready));
}

export function manualGroup(selected: ReturnType<typeof mergeRows>): Draft | undefined {
  if (selected.length < 2 || selected.length > 100 || selected.some((row) => row.ready || row.members.length !== 1))
    return;
  const rules = selected.flatMap((row) => row.draft.rules).reduce(appendRule, [] as Rule[]);
  if (rules.length > 100) return;
  return { name: selected[0].draft.name, rules, members: [...new Set(selected.flatMap((row) => row.members))] };
}
