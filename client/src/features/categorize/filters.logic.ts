import { ruleConditionText } from '@/domain/fieldRule';
import type { ParamlessKey } from '@shared/i18n';
import type en from './i18n/en';
import { payeeSection, type PayeeRow } from './review.logic';

type Label = ParamlessKey<typeof en>;
type Option = {
  value: string;
  labelKey: Label;
  /** Omit it for the option that keeps every row. */
  matches?: (row: PayeeRow) => boolean;
};
type Filter = { id: string; labelKey: Label; initial: string; options: readonly Option[] };

const hasCategory = (row: PayeeRow) => !!row.category;

/** The selects above the payee list. A new filter is one entry here (and its
 * strings): the bar, the list and the selection scope read this registry. */
export const PAYEE_FILTERS = [
  {
    id: 'source',
    labelKey: 'filter.source',
    initial: 'all',
    options: [
      { value: 'all', labelKey: 'source.all' },
      { value: 'auto', labelKey: 'source.auto', matches: (row) => row.draft.source === 'auto' },
      { value: 'jev', labelKey: 'source.jev', matches: (row) => row.draft.source === 'jev' },
      { value: 'user', labelKey: 'source.user', matches: (row) => row.draft.source === 'user' },
    ],
  },
  {
    id: 'category',
    labelKey: 'filter.category',
    initial: 'any',
    options: [
      { value: 'any', labelKey: 'filter.any' },
      { value: 'with', labelKey: 'filter.withCategory', matches: hasCategory },
      { value: 'without', labelKey: 'filter.withoutCategory', matches: (row) => !hasCategory(row) },
    ],
  },
  {
    id: 'type',
    labelKey: 'filter.type',
    initial: 'any',
    options: [
      { value: 'any', labelKey: 'filter.any' },
      { value: 'merge', labelKey: 'filter.merges', matches: (row) => row.ready || row.members.length > 1 },
      { value: 'single', labelKey: 'filter.singles', matches: (row) => !row.ready && row.members.length <= 1 },
    ],
  },
] as const satisfies readonly Filter[];

export type FilterId = (typeof PAYEE_FILTERS)[number]['id'];
export type FilterState = Readonly<Record<FilterId, string>>;
export const initialFilters = Object.fromEntries(PAYEE_FILTERS.map((f) => [f.id, f.initial])) as FilterState;

export function visiblePayees(rows: PayeeRow[], filters: FilterState, search: string) {
  const active = PAYEE_FILTERS.flatMap((filter: Filter) => {
    const option = filter.options.find((o) => o.value === filters[filter.id as FilterId]);
    return option?.matches ?? [];
  });
  const query = search.trim().toLowerCase();
  return rows
    .filter(
      (row) =>
        active.every((matches) => matches(row)) &&
        (!query ||
          [row.draft.name, ...row.members, ...(row.draft.aliases ?? []), ...row.draft.rules.map(ruleConditionText)].some(
            (text) => text.toLowerCase().includes(query),
          )),
    )
    .sort((a, b) => Number(payeeSection(a) === 'auto') - Number(payeeSection(b) === 'auto'));
}

/** The one-tap selections beside "Select all". */
export function categoryPicks(selectable: PayeeRow[]) {
  return [
    { labelKey: 'filter.withCategory', rows: selectable.filter(hasCategory) },
    { labelKey: 'filter.withoutCategory', rows: selectable.filter((row) => !hasCategory(row)) },
  ] as const;
}
