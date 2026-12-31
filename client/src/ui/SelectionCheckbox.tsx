/**
 * SelectionCheckbox: the 17px bordered row checkbox shared by every table
 * (register rows and header, transfer popover), filled when checked.
 */

import { Ionicons } from '@expo/vector-icons';
import { Pressable, StyleSheet, View, type GestureResponderEvent } from 'react-native';

import { colors } from '@/ui/theme';

export function SelectionCheckbox({
  checked,
  onToggle,
  label,
  disabled,
  marginRight = 4,
  emphasized,
}: {
  checked: boolean;
  onToggle: (event: GestureResponderEvent) => void;
  label: string;
  /** Reconciled rows are locked (syscd-app-lqu): renders but never toggles. */
  disabled?: boolean;
  /** Space after the box; the register keeps 4, tables that start flush use 0. */
  marginRight?: number;
  emphasized?: boolean;
}) {
  return (
    <Pressable
      onPress={disabled ? undefined : onToggle}
      disabled={disabled}
      hitSlop={6}
      accessibilityRole="checkbox"
      aria-checked={checked}
      accessibilityState={{ checked, disabled }}
      accessibilityLabel={label}
      style={[styles.checkCell, emphasized && { minHeight: 40, width: 32 }, { marginRight }]}
    >
      <View
        style={[
          styles.checkbox,
          emphasized && styles.emphasized,
          checked && styles.checkboxOn,
          disabled && styles.checkboxLocked,
        ]}
      >
        {checked ? <Ionicons name="checkmark" size={12} color={colors.white} /> : null}
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  checkCell: { width: 26, alignItems: 'center', justifyContent: 'center', flexShrink: 0 },
  checkbox: {
    width: 17,
    height: 17,
    borderRadius: 4,
    borderWidth: 1.5,
    borderColor: colors.faint,
    alignItems: 'center',
    justifyContent: 'center',
  },
  emphasized: { width: 20, height: 20, borderColor: colors.muted, borderRadius: 5 },
  checkboxOn: { backgroundColor: colors.indigo, borderColor: colors.indigo },
  checkboxLocked: { opacity: 0.35 },
});
