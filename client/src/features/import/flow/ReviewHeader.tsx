/** The same two groups and selection scope on desktop, tablet and phone. */
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { tCommon } from '@shared/i18n/common';
import { GhostButton } from '@/ui/bits';
import { Segments } from '@/ui/ReviewControls';
import { colors } from '@/ui/theme';
import { t } from '../i18n';
import { selectionSummary } from './importFlow.logic';
import type { ImportFlow } from './useImportFlow';

export function ReviewHeader({ flow }: { flow: ImportFlow }) {
  const { review, account, setGroup, setAllIncluded, importing } = flow;
  const { fresh, included, duplicates, showDuplicates, checking, error, retry } = review;
  const allIncluded = included.length === fresh.length;
  if (error) {
    return (
      <View style={s.line} accessibilityRole="alert">
        <Text style={[s.note, s.error]}>{error}</Text>
        {retry ? <GhostButton label={tCommon('retry')} onPress={() => void retry()} /> : null}
      </View>
    );
  }
  if (!account) return <Text style={s.note}>{t('review.needAccount')}</Text>;
  return (
    <View style={s.header}>
      {fresh.length > 0 && duplicates.length > 0 ? (
        <View style={s.tabs}>
          <Segments
            choices={[['new', t('review.new'), fresh.length], ['duplicates', t('review.duplicates'), duplicates.length]]}
            value={showDuplicates ? 'duplicates' : 'new'}
            pick={setGroup}
          />
        </View>
      ) : null}
      {review.ready && !duplicates.length ? <Text style={s.title}>{t('review.noDuplicates')}</Text> : null}
      <View style={s.line} accessibilityLiveRegion="polite">
        {checking ? <Text style={s.note}>{t('review.checking')}</Text> : null}
        {review.ready && showDuplicates ? (
          <View style={s.heading}>
            {!fresh.length ? <Text style={s.title}>{t('done.nothingNew')}</Text> : null}
            <Text style={s.note}>{t('review.skipping', { count: duplicates.length })}</Text>
          </View>
        ) : null}
        {review.ready && !showDuplicates ? (
          <>
            <Text style={s.note}>{selectionSummary(included.length, fresh.length)}</Text>
            <Pressable onPress={() => setAllIncluded(!allIncluded)} accessibilityRole="button" disabled={importing} hitSlop={8}>
              <Text style={s.link}>{allIncluded ? t('review.deselectAll') : t('review.selectAll')}</Text>
            </Pressable>
          </>
        ) : null}
      </View>
    </View>
  );
}

const s = StyleSheet.create({
  header: { gap: 8 },
  tabs: { width: '100%', maxWidth: 380 },
  line: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12, minHeight: 30 },
  heading: { gap: 4 },
  title: { color: colors.text, fontWeight: '700', fontSize: 16 },
  note: { color: colors.muted, fontSize: 13, flexShrink: 1 },
  error: { color: colors.redFg },
  link: { color: colors.indigo3, fontSize: 14, fontWeight: '600' },
});
