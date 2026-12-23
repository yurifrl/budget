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
