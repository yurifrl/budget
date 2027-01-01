import { useEffect, useMemo, useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { usePreviewClassificationsMutation } from '@/budget/data/api';
import { Action, Glyph, Sheet, r } from '@/ui/ReviewControls';
import { colors } from '@/ui/theme';
import { ConfidencePercent, PayeeDot } from './CategorizeBits';
import { CategorySheet } from './CategorySheet';
import { t } from './i18n';
import { classificationItems, type ClassificationEntry } from './review.logic';

/** Keep the reviewed selections fixed while the queue refreshes. Only the
 * categories can change here. The worker rejects the entire batch if the
 * pending payments change after the preview. */
export function ClassificationSheet({
  budgetId,
  entries,
  labels,
  selected,
  busy,
  choose,
  close,
  confirm,
}: {
  budgetId: string;
  entries: ClassificationEntry[];
  labels: ReadonlyMap<string, string>;
  /** How many payees were selected, to tell how many are left out. */
  selected: number;
  busy: boolean;
  choose: (key: string, category: string) => void;
  close: () => void;
  confirm: (revision: string) => void;
}) {
  const [preview, { data, isError }] = usePreviewClassificationsMutation();
  const [picking, pick] = useState<string | null>(null);
  const items = useMemo(() => classificationItems(entries), [entries]);
  useEffect(() => {
    if (items.length) void preview({ budget_id: budgetId, classifications: items });
  }, [budgetId, items, preview]);
  const count = items.reduce((sum, item) => sum + item.expected_count, 0);
  const skipped = selected - items.length;
  return (
    <Sheet
      title={t('batch.accept')}
      close={close}
      footer={
        <View style={r.inline}>
          <Action fill label={t('review.cancel')} onPress={close} />
          <Action
            fill
            active
            icon="check"
            label={t('group.apply') + ' · ' + count}
            disabled={busy || !items.length || !data}
            onPress={() => data && confirm(data.revision)}
          />
        </View>
      }
    >
      <Text style={r.note}>{t('batch.acceptHelp')}</Text>
      {skipped > 0 && <Text style={{ color: colors.yellow }}>{t('batch.skipped', { count: skipped })}</Text>}
      {isError ? (
        <Text accessibilityRole="alert" style={{ color: colors.yellow }}>
          {t('batch.previewFailed')}
        </Text>
      ) : (
        !data && items.length > 0 && <Text style={r.note}>{t('group.loading')}</Text>
      )}
      {entries.map((entry) => (
        <Entry key={entry.key} entry={entry} labels={labels} onPress={() => pick(entry.key)} />
      ))}
      {/* Inside the sheet: iOS only presents a second modal from the first one. */}
      {picking !== null && (
        <CategorySheet
          budgetId={budgetId}
          close={() => pick(null)}
          pick={(category) => {
            choose(picking, category);
            pick(null);
          }}
        />
      )}
    </Sheet>
  );
}

function Entry({
  entry: { name, item, confidence, chosen },
  labels,
  onPress,
}: {
  entry: ClassificationEntry;
  labels: ReadonlyMap<string, string>;
  onPress: () => void;
}) {
  const { payee_names: names, expected_count: count, category_id: category } = item;
  // A category created just now has no label until the list is read again.
  const label = category ? (labels.get(category) ?? t('group.loading')) : t('row.chooseCategory');
  const color = !category ? colors.yellow : chosen ? colors.violetLight : colors.mint;
  return (
    <View style={r.item}>
      <View style={r.inline}>
        <PayeeDot name={name} />
        <View style={[r.flex, { gap: 4 }]}>
          <Text style={r.bold}>{name}</Text>
          {names.length > 1 && <Text style={r.note}>{names.join(' · ')}</Text>}
        </View>
        <Text style={r.note}>{t('group.payments', { count })}</Text>
      </View>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t('batch.categoryFor', { payee: name, category: label })}
        style={({ pressed }) => [r.inline, r.field, chosen && r.accent, pressed && { opacity: 0.7 }]}
        onPress={onPress}
      >
        <Glyph name={chosen ? 'pencil-outline' : 'tag-outline'} size={16} color={color} />
        <Text style={[r.bold, r.flex, { color }]}>{label}</Text>
        {chosen && <Text style={r.note}>{t('batch.yourChoice')}</Text>}
        {confidence != null && <ConfidencePercent confidence={confidence} />}
        <Glyph name="chevron-down" size={18} />
      </Pressable>
    </View>
  );
}
