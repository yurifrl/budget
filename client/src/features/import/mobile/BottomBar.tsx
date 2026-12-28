/** The phone page's one primary action, pinned above the tab bar, with the line that says where it goes or why it waits. */

import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';

import { colors, radius } from '@/ui/theme';

export function BottomBar({
  label,
  note,
  onPress,
  disabled = false,
  busy = false,
}: {
  label: string;
  note: string | null;
  onPress: () => void;
  disabled?: boolean;
  busy?: boolean;
}) {
  const off = disabled || busy;
  return (
    <View style={styles.bar}>
      <View style={styles.inner}>
        {note ? (
          <Text style={styles.note} numberOfLines={1} accessibilityLiveRegion="polite">
            {note}
          </Text>
        ) : null}
        <Pressable
          onPress={onPress}
          disabled={off}
          accessibilityRole="button"
          aria-disabled={off}
          aria-busy={busy}
          style={({ pressed }) => [styles.button, disabled && styles.buttonOff, pressed && { backgroundColor: colors.indigo2 }]}>
          {busy ? <ActivityIndicator color={colors.white} /> : <Text style={[styles.label, disabled && styles.labelOff]}>{label}</Text>}
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  bar: {
    paddingHorizontal: 16,
    paddingTop: 10,
    paddingBottom: 12,
    backgroundColor: colors.bg2,
    borderTopWidth: 1,
    borderTopColor: colors.border,
    alignItems: 'center',
  },
  inner: { width: '100%', maxWidth: 640, gap: 8 },
  note: { color: colors.muted, fontSize: 13, textAlign: 'center' },
  button: { minHeight: 50, borderRadius: radius.r, backgroundColor: colors.indigo, alignItems: 'center', justifyContent: 'center' },
  buttonOff: { backgroundColor: colors.card2 },
  label: { color: colors.white, fontSize: 16, fontWeight: '700' },
  labelOff: { color: colors.muted },
});
