/** The groups of `bankRecordGroups`: a title and its label/value lines. */
import { Platform, StyleSheet, Text, View } from 'react-native';

import { colors } from '@/ui/theme';

import type { BankRecordGroup } from './bankRecord.logic';

export function BankRecordGroups({ groups }: { groups: readonly BankRecordGroup[] }) {
  return (
    <View style={styles.groups}>
      {groups.map((group) => (
        <View key={group.key}>
          <Text style={styles.title} accessibilityRole="header">
            {group.title}
          </Text>
          {group.lines.map((line) => (
            <View key={line.key} style={styles.line}>
              <Text style={styles.label}>{line.label}</Text>
              <Text selectable style={[styles.value, line.mono && styles.mono]}>
                {line.value}
              </Text>
            </View>
          ))}
        </View>
      ))}
    </View>
  );
}

// eslint-disable-next-line budget-i18n/no-untranslated-string -- font family names, not UI text
const mono = Platform.select({ ios: 'Menlo', android: 'monospace', default: 'ui-monospace, Menlo, monospace' });

const styles = StyleSheet.create({
  groups: { gap: 14, paddingBottom: 6 },
  title: { color: colors.text, fontSize: 13, fontWeight: '700', paddingBottom: 2 },
  line: { flexDirection: 'row', alignItems: 'flex-start', gap: 12, paddingVertical: 4 },
  label: { color: colors.muted, fontSize: 13, width: '38%', maxWidth: 170, flexShrink: 0 },
  value: { color: colors.text, fontSize: 13, flex: 1, minWidth: 0 },
  mono: { fontFamily: mono, fontSize: 12 },
});
