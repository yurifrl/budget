/**
 * The page's segmented tabs, each with how many items wait in it: the four
 * views in the header and the Transfers tab's account sub-tabs. A tab with
 * nothing waiting is dimmed but stays pressable.
 */

import { Pressable, StyleSheet, Text, View } from 'react-native';

import { colors, radius } from '@/ui/theme';

export interface TabSegment<K extends string> {
  id: K;
  label: string;
  /** Items waiting in the tab; omitted while unknown. */
  count?: number | string;
  /** Whether the tab counts as empty when a label is shown instead of a number. */
  empty?: boolean;
}

export function TabSegments<K extends string>({
  items,
  selected,
  onChange,
  accessibilityLabel,
}: {
  items: readonly TabSegment<K>[];
  selected: K | null;
  onChange: (id: K) => void;
  accessibilityLabel: string;
}) {
  return (
    <View style={styles.segments} accessibilityRole="tablist" accessibilityLabel={accessibilityLabel}>
      {items.map((item) => {
        const active = item.id === selected;
        const empty = (item.empty ?? item.count === 0) && !active;
        return (
          <Pressable
            key={item.id}
            onPress={() => onChange(item.id)}
            accessibilityRole="tab"
            accessibilityState={{ selected: active }}
            style={[styles.segment, active && styles.segmentActive, empty && styles.segmentEmpty]}>
            <Text style={[styles.text, active && styles.textActive]} numberOfLines={1}>
              {item.label}
            </Text>
            {item.count !== undefined ? (
              <Text style={[styles.count, active && styles.countActive]} numberOfLines={1}>
                {item.count}
              </Text>
            ) : null}
          </Pressable>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  segments: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignSelf: 'flex-start',
    // Wraps onto a second line on a phone instead of running off the screen.
    maxWidth: '100%',
    flexShrink: 1,
    gap: 2,
    backgroundColor: colors.card2,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.sm,
    padding: 3,
  },
  segment: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
    paddingVertical: 7,
    paddingHorizontal: 14,
    borderRadius: radius.field6,
  },
  segmentActive: { backgroundColor: colors.indigo },
  segmentEmpty: { opacity: 0.55 },
  text: { color: colors.muted, fontSize: 13, fontWeight: '600' },
  textActive: { color: colors.white },
  count: { color: colors.faint, fontSize: 12, fontWeight: '600', fontVariant: ['tabular-nums'] },
  countActive: { color: colors.white, opacity: 0.85 },
});
