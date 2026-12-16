/**
 * One queue row, shared by the expanded bundle cards, the "No suggestion"
 * group and the manual (one-by-one) list: date, payee and raw bank text,
 * account, signed amount, the row's chips (press to file) and the category
 * search. Layout wraps on narrow widths instead of clipping.
 *
 * With a `selection` the row is multi-selectable (the account register's
 * model): a leading checkbox (touch), web ctrl/cmd-click and shift-click on
 * the row's empty area; its own chips and picker keep their own presses.
 * `SelectAllHead` is the list head's select-all for the rows shown.
 */

import { Platform, StyleSheet, Text, View } from 'react-native';

import type { CategorizeQueueRow, CategorizeSuggestion } from '@/budget/data/api';
import { milliToCents } from '@/budget/data/mapping';
import { useBudgetShell } from '@/shell/context';
import { useMoneyFormat } from '@/ui/moneyFormat';
import { SelectionCheckbox } from '@/ui/SelectionCheckbox';
import { colors } from '@/ui/theme';
import { SelectableRow } from '@/ui/SelectableRow';
import type { RowSelection } from '@/ui/useRowSelection';

import { CategoryPicker, ConfidenceChip } from './CategorizeBits';
import { t } from './i18n';
import type { PickedCategory } from './page.logic';
import { manualStateLabel, SUGGESTION_LIMIT, topSuggestions } from './queue.logic';

/** The multi-select a list hands its rows (`useRowSelection`). */
export type QueueSelection = RowSelection;

export function QueueRowView({
  row,
  budgetId,
  onFileSuggestion,
  onPickCategory,
  disabled,
  showState,
  maxChips = SUGGESTION_LIMIT,
  selection,
}: {
  row: CategorizeQueueRow;
  budgetId: string | null;
  onFileSuggestion: (suggestion: CategorizeSuggestion) => void;
  onPickCategory: (category: PickedCategory) => void;
  disabled?: boolean;
  /** Manual rows show why they have no suggestion. */
  showState?: boolean;
  /** Chips drawn (the expanded bundle rows keep one: the bundle already names the category). */
  maxChips?: number;
  /** Makes the row multi-selectable. */
  selection?: QueueSelection;
}) {
  const { formatMoney, formatDate } = useMoneyFormat();
  const chips = topSuggestions(row.suggestions).slice(0, maxChips);
  const payee = row.payee?.trim() || t('row.unnamed');
  const raw = row.raw_bank_description?.trim();
  return (
    <SelectableRow
      id={row.transaction_id}
      selection={selection}
      checkboxLabel={t('select.row', { payee })}
      style={styles.row}>
      <Text style={styles.date}>{formatDate(row.date)}</Text>
      <View style={styles.who}>
        <Text style={styles.payee} numberOfLines={1}>
          {payee}
        </Text>
        {raw && raw !== payee ? (
          <Text style={styles.raw} numberOfLines={1}>
            {raw}
          </Text>
        ) : null}
      </View>
      <Text style={styles.account} numberOfLines={1}>
        {row.account_name}
      </Text>
      <Text style={[styles.amount, row.amount < 0 ? styles.out : styles.in]}>
        {formatMoney(milliToCents(row.amount))}
      </Text>
      <View style={styles.chips}>
        {chips.map((suggestion, index) => (
          <ConfidenceChip
            key={`${suggestion.category_id}-${index}`}
            suggestion={suggestion}
            onPress={disabled ? undefined : () => onFileSuggestion(suggestion)}
          />
        ))}
        {showState && chips.length === 0 ? <Text style={styles.state}>{manualStateLabel(row.state)}</Text> : null}
      </View>
      <CategoryPicker
        budgetId={budgetId}
        disabled={disabled}
        label={t('row.chooseA11y', { payee })}
        onPick={onPickCategory}
        style={styles.picker}
      />
    </SelectableRow>
  );
}

/** The list head's select-all: every row shown, with the web modifier hint beside it. */
export function SelectAllHead({ count, selection }: { count: number; selection: QueueSelection }) {
  // The modifier-click hint is for a desktop pointer; a phone uses the checkboxes.
  const shell = useBudgetShell();
  if (count === 0) return null;
  return (
    <View style={styles.head}>
      <SelectionCheckbox
        checked={selection.allSelected}
        onToggle={selection.toggleAll}
        label={t('select.all', { count })}
        marginRight={0}
      />
      <Text style={styles.headLabel}>{t('select.allShort')}</Text>
      {Platform.OS === 'web' && shell.isDesktop ? (
        <Text style={styles.headHint} numberOfLines={1}>
          {t('select.hint')}
        </Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  row: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 10,
    paddingVertical: 8,
    paddingHorizontal: 12,
    borderTopWidth: 1,
    borderTopColor: colors.border,
  },
  head: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingVertical: 6,
    paddingHorizontal: 12,
    borderTopWidth: 1,
    borderTopColor: colors.border,
  },
  headLabel: { color: colors.muted, fontSize: 12, fontWeight: '600' },
  headHint: { color: colors.faint, fontSize: 11, flexShrink: 1 },
  date: { color: colors.muted, fontSize: 12, width: 90, minWidth: 90, flexShrink: 0 },
  who: { flexGrow: 1.4, flexBasis: 180, minWidth: 150 },
  payee: { color: colors.text, fontSize: 13, fontWeight: '600' },
  raw: { color: colors.faint, fontSize: 11, marginTop: 1 },
  account: { color: colors.muted, fontSize: 12, flexGrow: 0.6, flexBasis: 100, minWidth: 90 },
  amount: { fontSize: 13, fontWeight: '700', textAlign: 'right', minWidth: 92 },
  out: { color: colors.redFg },
  in: { color: colors.greenPillFg },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, alignItems: 'center', flexGrow: 1, flexBasis: 220 },
  state: { color: colors.faint, fontSize: 11, fontStyle: 'italic' },
  picker: { minWidth: 132, flexGrow: 0 },
});
