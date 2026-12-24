/**
 * The Payees selection bar (shared SelectionPill): shown while at least two
 * payees are selected; "Merge…" opens the merge dialog for the selection and
 * "Clear" drops it (Esc does too, in the screen state).
 */

import { SelectionPill, SelectionPillButton, SelectionPillDivider } from '@/ui/SelectionPill';
import { t } from './i18n';

export function PayeeSelectionBar({
  count,
  bottom,
  onMerge,
  onClear,
}: {
  count: number;
  /** Distance from the screen's bottom edge. */
  bottom: number;
  onMerge: () => void;
  onClear: () => void;
}) {
  return (
    <SelectionPill count={t('select.count', { count })} bottom={bottom}>
      <SelectionPillButton
        icon="git-merge-outline"
        label={t('select.merge')}
        accessibilityLabel={t('select.mergeA11y')}
        disabled={count > 501}
        onPress={onMerge}
      />
      <SelectionPillDivider />
      <SelectionPillButton
        icon="close"
        label={t('select.clear')}
        accessibilityLabel={t('select.clearA11y')}
        onPress={onClear}
      />
    </SelectionPill>
  );
}
