/**
 * The Accounts header's Sync button with the bank status and the last-sync
 * line beside it. Phone: a full-width row (text left, button right).
 */

import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';

import { SyncIcon } from '@/ui/icons';
import { colors, radius } from '@/ui/theme';
import { t } from './i18n';
import type { AccountSync } from './useAccountSync';

const TONE_COLOR = {
  ok: colors.greenPillFg,
  warn: colors.yellowPillFg,
  bad: colors.redFg,
  off: colors.muted,
} as const;

export function AccountSyncButton({ sync, phone }: { sync: AccountSync; phone: boolean }) {
  return (
    <View style={[styles.wrap, phone && styles.wrapPhone]}>
      <View style={[styles.info, phone ? styles.infoPhone : styles.infoWide]}>
        <Text style={[styles.lastSync, !phone && styles.lastSyncWide]} numberOfLines={2}>
          {sync.lastSync}
        </Text>
        {sync.statuses.map((s) => (
          <View
            key={s.text}
            style={styles.status}
            accessible
            accessibilityLabel={t('sync.statusLabel', { status: s.text })}
          >
            <View style={[styles.dot, { backgroundColor: TONE_COLOR[s.tone] }]} />
            <Text style={styles.statusText} numberOfLines={1}>
              {s.text}
            </Text>
          </View>
        ))}
      </View>
      <Pressable
        onPress={sync.onPress}
        disabled={sync.disabled}
        accessibilityRole="button"
        accessibilityLabel={sync.label}
        accessibilityState={{ disabled: sync.disabled, busy: sync.syncing }}
        style={[styles.button, sync.disabled && !sync.syncing && styles.buttonOff]}
      >
        {sync.syncing ? (
          <ActivityIndicator size="small" color={colors.white} style={styles.spinner} />
        ) : (
          <SyncIcon size={14} color={colors.white} />
        )}
        <Text style={styles.buttonText}>{sync.label}</Text>
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { flexDirection: 'row', alignItems: 'center', gap: 12, flexShrink: 1, minWidth: 0 },
  wrapPhone: { alignSelf: 'stretch', marginVertical: 4 },
  info: { flexShrink: 1, minWidth: 0, gap: 2 },
  infoWide: { alignItems: 'flex-end' },
  infoPhone: { flex: 1 },
  lastSync: { color: colors.text, fontSize: 13, fontWeight: '600', fontVariant: ['tabular-nums'] },
  lastSyncWide: { textAlign: 'right' },
  status: { flexDirection: 'row', alignItems: 'center', gap: 6, maxWidth: '100%' },
  dot: { width: 8, height: 8, borderRadius: 4 },
  statusText: { color: colors.muted, fontSize: 12, flexShrink: 1 },
  button: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    // Same box as the Reconcile button beside it (ui IndigoButton).
    paddingVertical: 9,
    paddingHorizontal: 16,
    borderRadius: radius.pill,
    backgroundColor: colors.indigo,
  },
  buttonOff: { opacity: 0.5 },
  buttonText: { color: colors.white, fontWeight: '700', fontSize: 13 },
  spinner: { width: 14, height: 14, transform: [{ scale: 0.7 }] },
});
