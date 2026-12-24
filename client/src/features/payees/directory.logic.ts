import type { GroupSuggestion, groupQueue } from '@shared/contracts/categorize';
import type { OperationOutput } from '@shared/operation-contract';
import type { PayeeAdminRow } from '@/budget/data/rows';
import { conflictingAnswers } from './merge.logic';
import { groupPayees } from './renameRules.logic';

type Queue = OperationOutput<typeof groupQueue>;
export type DirectoryFilter = 'review' | 'raw' | 'consolidated' | 'all';
export type Proposal = {
  name: string;
  confidence?: number;
  members: PayeeAdminRow[];
  rules: GroupSuggestion['rules'];
  payee_names?: string[];
  ready: boolean;
  count: number;
};

function proposalsFor(rows: PayeeAdminRow[], suggestions: GroupSuggestion[], threshold: number, dismissed: string[]) {
  const indexed = new Map(rows.map((p) => [p.name, p]));
  const covered = new Set<string>();
  const targets = new Set<string>();
  const proposals: Proposal[] = [];
  for (const { name, members: names, confidence, rules, payee_names } of suggestions) {
    if (!names || names.length < 2 || (confidence ?? 1) < threshold || dismissed.includes(name)) continue;
    const members = names.map((n) => indexed.get(n)).filter((p) => p !== undefined);
    if (members.length !== names.length || new Set(names).size !== names.length || targets.has(name)) continue;
    if (members.some((p) => covered.has(p.id) || targets.has(p.name))) continue;
    const existing = indexed.get(name);
    if (existing && !names.includes(name)) continue;
    const count = members.reduce((sum, p) => sum + p.transaction_count, 0);
    proposals.push({ name, confidence, members, rules, payee_names, count, ready: !conflictingAnswers(members) });
    targets.add(name);
    for (const p of members) covered.add(p.id);
  }
  return { proposals, covered };
}

/** Membership is independent of the default category. The directory tabs
 * expose the saved identities, even while Review has a suggested name. */
export function payeeDirectory(
  all: PayeeAdminRow[],
  queue: Queue | undefined,
  closed: ReadonlySet<string>,
  filter: DirectoryFilter,
  search: string,
  threshold: number,
  dismissed: string[],
) {
  const pending = new Map<string, number>();
  for (const g of queue?.groups ?? []) if (g.id) pending.set(g.id, g.pending_count ?? g.count);
  const { payees, transfers } = groupPayees(all, '', closed);
  const review = payees.filter((p) => !p.consolidated_source || pending.get(p.id));
  const raw = payees.filter((p) => !p.consolidated_source);
  const { proposals, covered } = proposalsFor(payees, queue?.suggestions ?? [], threshold, dismissed);
  const choices = {
    review: review.filter((p) => !covered.has(p.id)),
    all: payees,
    raw,
    consolidated: payees.filter((p) => p.consolidated_source),
  };
  const query = search.trim().toLowerCase();
  const visible = groupPayees(choices[filter], search, closed).payees;
  if (filter === 'review') visible.sort((a, b) => (pending.get(b.id) ?? 0) - (pending.get(a.id) ?? 0));
  return {
    pending,
    rawCount: raw.length,
    consolidatedCount: payees.length - raw.length,
    pendingCount: [...pending.values()].reduce((n, count) => n + count, 0),
    payees: visible,
    transfers: filter === 'all' ? groupPayees(transfers, search, closed).transfers : [],
    proposals:
      filter === 'review'
        ? proposals.filter(
            (p) => !query || [p.name, ...p.members.map((m) => m.name)].some((n) => n.toLowerCase().includes(query)),
          )
        : [],
  };
}
