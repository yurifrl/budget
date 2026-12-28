/** The column mapper on the phone: for each role, the file's own columns as chips, with the first value under each. */

import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { CheckRow } from '../flow/cells';
import { COLUMN_ROLES, DELIMITERS } from '../flow/mappingOptions';
import { parserMessage } from '../flow/parserMessages';
import type { ImportFlow } from '../flow/useImportFlow';
import { t } from '../i18n';
import { colors, radius } from '@/ui/theme';
import { mapperColumns } from './mobileImport.logic';
import { styles as shared } from './styles';

export function MobileMapping({ flow }: { flow: ImportFlow }) {
  const { rawText, mapping, setMapping, mappingNote, mapped } = flow;
  const columns = mapperColumns(rawText, mapping);
  return (
    <View style={{ gap: 14 }}>
      <View style={{ gap: 4 }}>
        <Text style={shared.title}>{t('mapping.title')}</Text>
        <Text style={[shared.sub, { lineHeight: 18 }]}>{t('mapping.intro')}</Text>
        {mappingNote ? <Text style={shared.sub}>{mappingNote}</Text> : null}
      </View>

      <View style={[shared.card, styles.block]}>
        <Text style={shared.sectionTitle}>{t('mapping.delimiter')}</Text>
        <View style={styles.chips}>
          {DELIMITERS.map(({ value, label }) => (
            <Chip key={value} label={label} on={mapping.delimiter === value} onPress={() => setMapping({ ...mapping, delimiter: value })} />
          ))}
        </View>
        <View style={styles.checks}>
          <CheckRow
            checked={mapping.headerRow === 0}
            label={t('mapping.firstRowHeader')}
            onToggle={() => setMapping({ ...mapping, headerRow: mapping.headerRow === 0 ? -1 : 0 })}
          />
          <CheckRow
            checked={mapping.chargePositive}
            label={t('mapping.chargesPositive')}
            onToggle={() => setMapping({ ...mapping, chargePositive: !mapping.chargePositive })}
          />
        </View>
      </View>

      <View style={shared.card}>
        {COLUMN_ROLES.map(({ key, label }, i) => (
          <View key={key} style={[styles.role, i > 0 && styles.divided]}>
            <Text style={[shared.sectionTitle, styles.roleLabel]}>{label}</Text>
            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.roleChips}>
              {columns.map((c) => {
                const on = mapping.columns[key] === c.index;
                return (
                  <Chip
                    key={c.index}
                    label={c.label}
                    sample={c.sample}
                    on={on}
                    accessibilityLabel={`${label}: ${c.label}`}
                    // Tapping the chosen column again clears the role.
                    onPress={() => setMapping({ ...mapping, columns: { ...mapping.columns, [key]: on ? -1 : c.index } })}
                  />
                );
              })}
            </ScrollView>
          </View>
        ))}
      </View>

      {mapped && mapped.errors.length > 0 && mapped.rows.length > 0 ? (
        <View style={shared.warn}>
          <Text style={shared.warnText}>{t('file.issues', { count: mapped.errors.length })}</Text>
          {mapped.errors.slice(0, 3).map((line, i) => (
            <Text key={i} style={shared.warnText} numberOfLines={2}>
              {parserMessage(line)}
            </Text>
          ))}
        </View>
      ) : null}
    </View>
  );
}

function Chip({
  label,
  sample,
  on,
  onPress,
  accessibilityLabel,
}: {
  label: string;
  sample?: string;
  on: boolean;
  onPress: () => void;
  accessibilityLabel?: string;
}) {
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="radio"
      accessibilityLabel={accessibilityLabel}
      aria-checked={on}
      style={[styles.chip, on && styles.chipOn]}>
      <Text style={[styles.chipText, on && styles.chipTextOn]} numberOfLines={1}>
        {label}
      </Text>
      {sample ? (
        <Text style={[styles.sample, on && styles.sampleOn]} numberOfLines={1}>
          {sample}
        </Text>
      ) : null}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  block: { padding: 14, gap: 10 },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  checks: { gap: 14, paddingTop: 4 },
  role: { paddingVertical: 12, gap: 8 },
  roleLabel: { paddingHorizontal: 14 },
  roleChips: { gap: 8, paddingHorizontal: 14 },
  divided: { borderTopWidth: 1, borderTopColor: colors.border },
  chip: {
    minHeight: 40,
    maxWidth: 170,
    justifyContent: 'center',
    paddingHorizontal: 13,
    paddingVertical: 7,
    borderRadius: radius.card10,
    borderWidth: 1,
    borderColor: colors.border2,
    backgroundColor: colors.card2,
  },
  chipOn: { backgroundColor: colors.indigo, borderColor: colors.indigo },
  chipText: { color: colors.text, fontSize: 14, fontWeight: '600' },
  chipTextOn: { color: colors.white },
  sample: { color: colors.muted, fontSize: 12 },
  sampleOn: { color: colors.white },
});
