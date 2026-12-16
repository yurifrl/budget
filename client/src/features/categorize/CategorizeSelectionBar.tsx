/**
 * The Categorize selection bar (None and Bundles): the shared selection pill
 * with the count and total of the selected rows, "Categorize as…" (one
 * category for all of them; the list opens upward, the bar sits at the
 * bottom), "Leave uncategorized" and "Clear".
 */

import { StyleSheet } from 'react-native';

import { useMoneyFormat } from '@/ui/moneyFormat';
import { SelectionPill, SelectionPillButton, SelectionPillDivider } from '@/ui/SelectionPill';

import { CategoryPicker } from './CategorizeBits';
import { t } from './i18n';
import type { CategorizeSelection } from './useCategorizeSelection';

export function CategorizeSelectionBar({
  budgetId,
  selection,
  disabled,
  bottom,
}: {
  budgetId: string | null;
  selection: CategorizeSelection;
  /** A request is in flight or the list is reloading: the bulk actions wait. */
  disabled: boolean;
  bottom: number;
}) {
  const { formatMoney } = useMoneyFormat();
  const { count } = selection;
  if (count === 0) return null;
  return (
    <SelectionPill count={t('select.count', { count, total: formatMoney(selection.totalCents) })} bottom={bottom}>
      <SelectionPillDivider />
      <CategoryPicker
        budgetId={budgetId}
        disabled={disabled}
        onPick={selection.queue.categorize}
        placeholder={t('select.categorizeAs')}
        label={t('select.categorizeAsA11y', { count })}
        style={styles.picker}
        dropUp
      />
      <SelectionPillButton icon="remove-circle-outline" label={t('one.skip')} onPress={selection.queue.leave} disabled={disabled} />
      <ClearButton selection={selection} />
    </SelectionPill>
  );
}

function ClearButton({ selection }: { selection: CategorizeSelection }) {
  return (
    <>
      <SelectionPillDivider />
      <SelectionPillButton
        icon="close"
        label={t('select.clear')}
        accessibilityLabel={t('select.clearA11y')}
        onPress={selection.clear}
      />
    </>
  );
}

const styles = StyleSheet.create({
  picker: { width: 190, marginHorizontal: 4 },
});
