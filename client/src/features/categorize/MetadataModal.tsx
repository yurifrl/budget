/**
 * The row's stored bank metadata viewer (budget-zxip): a flat path/value list
 * of the metadata kept for one transaction, with the raw JSON below. Opened
 * from the small metadata icon on a row of the Transfers tab.
 */

import { Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { colors, radius } from '@/ui/theme';

import { t } from './i18n';
import { metadataEntries } from './transferPayees.logic';

export function MetadataModal({
  metadata,
  onClose,
}: {
  /** Null when closed; the stored metadata of the viewed row otherwise. */
  metadata: Record<string, unknown> | null;
  onClose: () => void;
}) {
  const entries = metadataEntries(metadata);
  return (
    <Modal visible={metadata !== null} transparent animationType="fade" onRequestClose={onClose}>
      <View style={styles.root}>
        <Pressable style={StyleSheet.absoluteFill} onPress={onClose} accessibilityLabel={t('transferPayee.metadataClose')} />
        <View style={styles.sheet}>
          <View style={styles.head}>
            <Text style={styles.title}>{t('transferPayee.metadataTitle')}</Text>
            <Pressable onPress={onClose} accessibilityRole="button">
              <Text style={styles.close}>{t('transferPayee.metadataClose')}</Text>
            </Pressable>
          </View>
          <ScrollView style={styles.body}>
            {entries.length === 0 ? (
              <Text style={styles.empty}>{t('transferPayee.metadataEmpty')}</Text>
            ) : (
              entries.map((entry, index) => (
                <View key={`${entry.path}-${index}`} style={styles.row}>
                  <Text style={styles.path} selectable>
                    {entry.path || 'value'}
                  </Text>
                  <Text style={styles.value} selectable>
                    {entry.value}
                  </Text>
                </View>
              ))
            )}
            {metadata ? (
              <>
                <Text style={styles.rawTitle}>{t('transferPayee.metadataRaw')}</Text>
                <Text style={styles.raw} selectable>
                  {JSON.stringify(metadata, null, 2)}
                </Text>
              </>
            ) : null}
          </ScrollView>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 16, backgroundColor: 'rgba(0,0,0,0.55)' },
  sheet: {
    width: '100%',
    maxWidth: 640,
    maxHeight: '85%',
    backgroundColor: colors.card,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.card10,
    padding: 14,
    gap: 10,
  },
  head: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12 },
  title: { color: colors.text, fontSize: 15, fontWeight: '700' },
  close: { color: colors.indigo, fontSize: 13, fontWeight: '600' },
  body: { flexGrow: 0 },
  empty: { color: colors.muted, fontSize: 12 },
  row: { flexDirection: 'row', alignItems: 'flex-start', gap: 10, paddingVertical: 4, borderBottomWidth: 1, borderBottomColor: colors.border2 },
  path: { color: colors.muted, fontSize: 11, flexBasis: 180, flexShrink: 1 },
  value: { color: colors.text, fontSize: 12, flex: 1, minWidth: 0 },
  rawTitle: { color: colors.faint, fontSize: 10, fontWeight: '700', letterSpacing: 0.7, marginTop: 12, marginBottom: 4 },
  raw: { color: colors.muted, fontSize: 11, fontFamily: 'monospace' },
});
