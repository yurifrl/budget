import { StyleSheet, Text, View } from 'react-native';
import { Combobox } from '@/ui/combobox';
import { r } from '@/ui/ReviewControls';
import { colors } from '@/ui/theme';
import { PAYEE_FILTERS, type FilterState } from './filters.logic';
import { t } from './i18n';

/** Room for the longest option (bold 13px text, padding and chevron), so no
 * choice is cut in either language. The selects wrap when the list is narrow. */
const widthFor = (labels: string[]) => Math.max(76, Math.max(...labels.map((x) => x.length)) * 6.8 + 38);

/** One select per entry of the registry. */
export function FilterBar({ filters, change }: { filters: FilterState; change: (next: FilterState) => void }) {
  return (
    <View style={styles.bar}>
      {PAYEE_FILTERS.map(({ id, labelKey, initial, options }) => {
        const value = filters[id];
        const choices = options.map((o) => ({ key: o.value, label: t(o.labelKey) }));
        return (
          <View key={id} style={[styles.field, { flexBasis: widthFor(choices.map((o) => o.label)) }]}>
            <Text style={r.eyebrow}>{t(labelKey)}</Text>
            <Combobox
              pickOnly
              chevron
              value={choices.find((o) => o.key === value)?.label ?? ''}
              onChangeText={() => undefined}
              options={choices}
              onPick={(next) => change({ ...filters, [id]: next })}
              accessibilityLabel={t(labelKey)}
              style={[styles.select, value !== initial && styles.active]}
            />
          </View>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  // Above the list on native, where an open select is drawn in place.
  bar: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, zIndex: 30 },
  field: { flexGrow: 1, gap: 4 },
  select: {
    minWidth: 0,
    minHeight: 36,
    borderRadius: 8,
    borderColor: colors.reviewLine,
    backgroundColor: colors.bg,
    fontWeight: '700',
  },
  active: { backgroundColor: colors.indigoSoft, borderColor: colors.violetLine },
});
