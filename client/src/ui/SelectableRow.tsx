/**
 * A list row that takes part in a multi-select (`useRowSelection`): a leading
 * checkbox (touch), the selected highlight, and web ctrl/cmd-click and
 * shift-click on the row's empty area. The row's own controls (chips,
 * pickers, buttons) keep their own presses. Without a selection it is a plain
 * row. The caller lays the row out (`style`) and supplies the checkbox's
 * accessible name, already translated.
 */

import type { ReactNode } from 'react';
import { Pressable, StyleSheet, View, type StyleProp, type ViewStyle } from 'react-native';

import { SelectionCheckbox } from '@/ui/SelectionCheckbox';
import { colors } from '@/ui/theme';
import { noShiftTextSelect, type RowSelection } from '@/ui/useRowSelection';

export function SelectableRow({
  id,
  selection,
  checkboxLabel,
  style,
  children,
}: {
  /** The row's id in the selection. */
  id: string;
  selection?: RowSelection;
  checkboxLabel: string;
  style: StyleProp<ViewStyle>;
  children: ReactNode;
}) {
  if (!selection) return <View style={style}>{children}</View>;
  const selected = selection.selectedIds.has(id);
  return (
    <Pressable
      onPress={(e) => selection.pressRow(id, e)}
      focusable={false}
      style={[style, selected && styles.selected]}
      {...noShiftTextSelect}>
      <SelectionCheckbox
        checked={selected}
        onToggle={() => selection.toggleRow(id)}
        label={checkboxLabel}
        marginRight={0}
      />
      {children}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  selected: { backgroundColor: colors.indigoSoft },
});
