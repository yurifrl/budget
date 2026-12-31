/** The Possible duplicates tab of the Transfers page (budget-ylp1). */
import { useMemo } from 'react';
import { StyleSheet, Text, View } from 'react-native';

import { useCategoryName } from '@/features/transfers';
import { GhostButton } from '@/ui/bits';
import { useMoneyFormat } from '@/ui/moneyFormat';
import { Glyph, r } from '@/ui/ReviewControls';
import { colors } from '@/ui/theme';

import { DuplicateCard } from './DuplicateCard';
import { duplicateCards } from './duplicates.logic';
import { t } from './i18n';
import type { DuplicatesState } from './useDuplicates';

export function DuplicatesView({ duplicates }: { duplicates: DuplicatesState }) {
  const { pairs, transfers, failed, busy } = duplicates;
  const { formatDate } = useMoneyFormat();
  const categoryName = useCategoryName();
  const cards = useMemo(
    () => duplicateCards(transfers ?? [], pairs ?? [], formatDate, categoryName),
    [transfers, pairs, formatDate, categoryName],
  );
  const read = pairs !== undefined && transfers !== undefined;

  return (
    <View style={styles.wrap}>
      {failed ? (
        <View style={r.wrap}>
          <Text style={r.note}>{t('failed')}</Text>
          <GhostButton label={t('retry')} onPress={duplicates.retry} />
        </View>
      ) : null}
      {cards.length > 0 ? (
        <>
          <Text style={r.note}>{t('lead')}</Text>
          {cards.map((card) => (
            <DuplicateCard key={card.key} card={card} busy={busy} onKeep={() => duplicates.keep(card.target)} onDismiss={() => duplicates.dismiss(card.target)} />
          ))}
        </>
      ) : failed ? null : !read ? (
        <Text style={r.note}>{t('loading')}</Text>
      ) : (
        <View style={[r.panel, r.center, styles.empty]}>
          <Glyph name="check-circle-outline" color={colors.mint} size={44} />
          <Text style={r.heading}>{t('done')}</Text>
          <Text style={r.note}>{t('empty')}</Text>
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { gap: 14 },
  empty: { paddingVertical: 48 },
});
