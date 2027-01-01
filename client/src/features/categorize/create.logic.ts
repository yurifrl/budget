import { mergeItem, type MergeItem } from '@shared/contracts/categorize';
import type { PayeeAdminRow } from '@/budget/data/rows';
import type { Draft, PayeeRow } from './review.logic';

/** Payees a person or Jev saved, by lower-case name. Only these can be joined by name. */
export function savedPayees(payees: PayeeAdminRow[] | undefined): ReadonlyMap<string, PayeeAdminRow> {
  return new Map(
    (payees ?? [])
      .filter((p) => !p.deleted && !p.transfer_account_id && p.answer?.kind !== 'transfer')
      .filter((p) => p.consolidated_source || p.rename_rules?.length)
      .map((p) => [p.name.toLowerCase(), p]),
  );
}

/** The saved payee this row would add to: it has the row's name without being one of its members. */
export function joinedPayee(draft: Draft, members: string[], saved: ReturnType<typeof savedPayees>) {
  const payee = draft.name === draft.owner ? undefined : saved.get(draft.name.trim().toLowerCase());
  return payee && !members.includes(payee.name) ? payee : undefined;
}

export function createItem({ draft, members }: Pick<PayeeRow, 'draft' | 'members'>, joins?: string): MergeItem {
  return {
    name: joins ?? draft.name,
    source: draft.ai ? 'jev' : 'user',
    rules: draft.rules,
    payee_names: draft.payee_names,
    members,
    include_categorized: !!draft.hasHistory,
    unique_name: !joins && draft.name !== draft.owner,
  };
}

export type PayeeCreation = { key?: string; item: MergeItem; count: number; confidence?: number; joins?: string };
export type LeftOut = { created: number; invalid: number; duplicate: string[]; conflict: string[] };

/** The batch is one write, so anything known to fail is left out and told apart before it is sent. */
export function createPlan(rows: PayeeRow[], saved: ReturnType<typeof savedPayees>) {
  const entries: PayeeCreation[] = [];
  const leftOut: LeftOut = { created: 0, invalid: 0, duplicate: [], conflict: [] };
  const taken = new Set<string>();
  for (const row of rows) {
    const { key, draft, members, count, defaults } = row;
    if (row.created) {
      leftOut.created++;
      continue;
    }
    const payee = joinedPayee(draft, members, saved);
    const item = mergeItem.safeParse(createItem(row, payee?.name));
    const names = [...new Set([...members, payee?.name ?? draft.name].map((n) => n.toLowerCase()))];
    const category = payee?.answer?.kind === 'category' ? payee.answer.category_id : undefined;
    if (!item.success) leftOut.invalid++;
    else if (names.some((n) => taken.has(n))) leftOut.duplicate.push(draft.name);
    // Two default categories need a choice, which only a creation on its own offers.
    else if (rows.length > 1 && category && defaults.some((id) => id !== category)) leftOut.conflict.push(draft.name);
    else {
      for (const n of names) taken.add(n);
      entries.push({ key, item: item.data, count, confidence: draft.confidence, joins: payee?.name });
    }
  }
  return { entries, leftOut };
}
