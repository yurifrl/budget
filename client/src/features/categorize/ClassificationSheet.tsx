import { useEffect } from 'react';
import { Text, View } from 'react-native';
import { usePreviewClassificationsMutation } from '@/budget/data/api';
import { Action, Glyph, Sheet, r } from '@/ui/ReviewControls';
import { colors } from '@/ui/theme';
import { PayeeDot } from './CategorizeBits';
import { t } from './i18n';
import type { ClassificationEntry } from './review.logic';

/** Keep the reviewed selections fixed while the queue refreshes. The worker
 * rejects the entire batch if the pending payments change after this preview. */
export function ClassificationSheet({
  budgetId,
  entries,
  skipped,
  busy,
  close,
  confirm,
}: {
  budgetId: string;
  entries: ClassificationEntry[];
  skipped: number;
  busy: boolean;
  close: () => void;
  confirm: (revision: string) => void;
}) {
  const [preview, { data, isError }] = usePreviewClassificationsMutation();
  useEffect(() => {
    void preview({ budget_id: budgetId, classifications: entries.map((e) => e.item) });
  }, [budgetId, entries, preview]);
  const count = entries.reduce((sum, { item }) => sum + item.expected_count, 0);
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
            disabled={busy || !data}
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
        !data && <Text style={r.note}>{t('group.loading')}</Text>
      )}
      {entries.map(({ key, name, item, label }) => (
        <View key={key} style={[r.item, r.inline]}>
          <PayeeDot name={name} />
          <View style={[r.flex, { gap: 4 }]}>
            <Text style={r.bold}>{name}</Text>
            {item.payee_names.length > 1 && <Text style={r.note}>{item.payee_names.join(' · ')}</Text>}
            <View style={[r.inline, { gap: 4 }]}>
              <Glyph name="tag-outline" size={14} color={colors.mint} />
              <Text style={[r.note, r.flex, { color: colors.mint }]}>{label}</Text>
            </View>
          </View>
          <Text style={r.note}>{t('group.payments', { count: item.expected_count })}</Text>
        </View>
      ))}
    </Sheet>
  );
}
