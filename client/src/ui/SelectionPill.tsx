/**
 * The floating selection bar (YNAB register reference): a deep indigo pill
 * centered at the bottom of its screen, holding an optional close ×, the
 * count line and the feature's bulk actions. Shared by the account register
 * and Categorize; each feature fills it with its own buttons and owns the
 * selection state and actions. Text arrives already translated.
 */

import type { ComponentProps, ReactNode } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';

import { colors } from '@/ui/theme';

/** YNAB reference pill — deeper than the theme indigo accents. */
const SELECTION_BAR_BG = '#4a3fa5';

export function SelectionPill({
  count,
  onClose,
  closeLabel,
  bottom = 14,
  onInsetChange,
  children,
}: {
  /** "3 Transactions", "3 selected · R$ 120,00". */
  count: string;
  /** The × at the start; omit when the bar has its own Clear button. */
  onClose?: () => void;
  closeLabel?: string;
  /** Distance from the screen's bottom edge (raised above toasts). */
  bottom?: number;
  /** Space to reserve at the end of a scrollable list as the bar wraps. */
  onInsetChange?: (inset: number) => void;
  children: ReactNode;
}) {
  return (
    <View
      style={[styles.wrap, { bottom }]}
      pointerEvents="box-none"
      onLayout={onInsetChange && ((event) => onInsetChange(event.nativeEvent.layout.height + bottom))}>
      <View style={styles.bar}>
        {onClose ? (
          <Pressable
            style={({ pressed }) => [styles.barIcon, pressed && styles.barBtnPressed]}
            onPress={onClose}
            accessibilityRole="button"
            accessibilityLabel={closeLabel}>
            <Ionicons name="close" size={16} color={colors.white} />
          </Pressable>
        ) : null}
        <Text style={styles.count} accessibilityLiveRegion="polite">
          {count}
        </Text>
        {children}
      </View>
    </View>
  );
}

/** A button on the pill: white icon and label, light press wash. */
export function SelectionPillButton({
  icon,
  label,
  onPress,
  accessibilityLabel,
  disabled = false,
  disabledReason,
}: {
  icon?: ComponentProps<typeof Ionicons>['name'];
  label: string;
  onPress: () => void;
  accessibilityLabel?: string;
  disabled?: boolean;
  /** Include the explanation shown in the bar in the disabled action's accessible name. */
  disabledReason?: string;
}) {
  const inactive = disabled || !!disabledReason;
  const name = accessibilityLabel ?? label;
  return (
    <Pressable
      style={({ pressed }) => [
        styles.barBtn,
        pressed && styles.barBtnPressed,
        disabledReason ? styles.barBtnLocked : disabled && styles.barBtnOff,
      ]}
      onPress={onPress}
      disabled={inactive}
      accessibilityRole="button"
      accessibilityState={{ disabled: inactive }}
      accessibilityLabel={disabledReason ? name + '. ' + disabledReason : name}>
      {icon ? <Ionicons name={icon} size={15} color={colors.white} /> : null}
      <Text style={styles.barBtnText}>{label}</Text>
    </Pressable>
  );
}

/** The thin vertical rule between groups of pill buttons. */
export function SelectionPillDivider() {
  return <View style={styles.divider} />;
}

const styles = StyleSheet.create({
  wrap: {
    position: 'absolute',
    left: 0,
    right: 0,
    alignItems: 'center',
    zIndex: 20,
  },
  bar: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'center',
    alignItems: 'center',
    gap: 2,
    maxWidth: '96%',
    backgroundColor: SELECTION_BAR_BG,
    borderRadius: 10,
    paddingHorizontal: 10,
    paddingVertical: 8,
    shadowColor: colors.black,
    shadowOpacity: 0.35,
    shadowRadius: 10,
    shadowOffset: { width: 0, height: 4 },
    elevation: 10,
  },
  barIcon: { width: 26, height: 26, alignItems: 'center', justifyContent: 'center', borderRadius: 6 },
  barBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 10,
    height: 30,
    borderRadius: 6,
  },
  barBtnPressed: { backgroundColor: 'rgba(255,255,255,0.18)' },
  barBtnOff: { opacity: 0.45 },
  barBtnLocked: { opacity: 0.8 },
  barBtnText: { color: colors.white, fontSize: 14 },
  count: { color: colors.white, fontSize: 14, fontWeight: '600', marginLeft: 4, marginRight: 6 },
  divider: { width: 1, height: 20, backgroundColor: 'rgba(255,255,255,0.25)', marginHorizontal: 6 },
});
