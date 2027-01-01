import { Pressable, StyleSheet, Text, View } from 'react-native';
import { Action, r } from '@/ui/ReviewControls';
import { SelectionCheckbox } from '@/ui/SelectionCheckbox';
import type { useRowSelection } from '@/ui/useRowSelection';
import { categoryPicks } from './filters.logic';
import { t } from './i18n';
import { MAX_GROUP_PAYEES, type PayeeRow } from './review.logic';

/** "Select all" and the quick picks above the list. */
export function SelectionHead({
  selection,
  selectable,
  pick,
  busy,
  mobile,
  overLimit,
}: {
  selection: ReturnType<typeof useRowSelection>;
  selectable: PayeeRow[];
  pick: (rows: PayeeRow[]) => void;
  busy: boolean;
  mobile: boolean;
  overLimit: boolean;
}) {
  if (!selectable.length) return null;
  const { allSelected, toggleAll, clear } = selection;
  const toggle = allSelected ? clear : toggleAll;
  const label = allSelected ? t('batch.clear') : t('select.all', { count: selectable.length });
  return (
    <View style={[r.wrap, styles.head, mobile && { paddingLeft: 5 }]}>
      <SelectionCheckbox
        checked={allSelected}
        label={label}
        onToggle={toggle}
        disabled={busy && !allSelected}
        marginRight={0}
        emphasized
      />
      <Pressable accessibilityRole="button" accessibilityLabel={label} disabled={busy && !allSelected} onPress={toggle}>
        <Text style={r.bold}>{allSelected ? t('select.clear') : t('select.allShort')}</Text>
      </Pressable>
      {overLimit ? (
        <Text style={[r.note, styles.hint]}>{t('batch.limit', { max: MAX_GROUP_PAYEES })}</Text>
      ) : (
        !mobile && process.env.EXPO_OS === 'web' && <Text style={[r.note, styles.hint]}>{t('select.hint')}</Text>
      )}
      {categoryPicks(selectable).map(
        ({ labelKey, rows }) =>
          !!rows.length && (
            <Action key={labelKey} small label={t(labelKey)} disabled={busy} onPress={() => pick(rows)} />
          ),
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  head: { paddingLeft: 9, gap: 5 },
  // Takes the rest of the first line, so the quick picks start the next one.
  hint: { flexGrow: 1, flexBasis: 170 },
});
