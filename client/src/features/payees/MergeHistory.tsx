/**
 * Recent merges under the payee list, newest first: "A, B → X · date · Undo".
 * Undo calls budget_payees_merge_undo for that merge; the server puts back
 * what still holds what the merge left. Hidden while there are no merges.
 */

import { useState } from 'react';
import { Pressable, Text, View } from 'react-native';

import { useMoneyFormat } from '@/ui/moneyFormat';
import { tCommon } from '@shared/i18n/common';
import { t } from './i18n';
import { mergeHistoryNames } from './merge.logic';
import type { PayeeMergeHistoryRow } from './mergeHistory.api';
import { styles } from './styles';

export function MergeHistory({
  merges,
  loading,
  error,
  undoing,
  onUndo,
}: {
  merges: readonly PayeeMergeHistoryRow[];
  loading: boolean;
  error: string | null;
  undoing: boolean;
  onUndo: (mergeId: string) => Promise<void>;
}) {
  const money = useMoneyFormat();
  const [open, setOpen] = useState(true);

  if (!loading && !error && merges.length === 0) return null;

  return (
    <View style={styles.historyBlock}>
      <Pressable
        onPress={() => setOpen(!open)}
        accessibilityRole="button"
        accessibilityLabel={t('history.toggle')}
        accessibilityState={{ expanded: open }}
        style={styles.groupHeader}>
        <Text style={styles.groupChevron}>{open ? '▾' : '▸'}</Text>
        <Text style={styles.groupTitle}>{t('history.title')}</Text>
      </Pressable>
      {open ? (
        loading ? (
          <Text style={styles.empty}>{tCommon('loading')}</Text>
        ) : error ? (
          <Text style={styles.error} accessibilityRole="alert">
            {error}
          </Text>
        ) : (
          merges.map((row) => {
            const names = mergeHistoryNames(row);
            return (
              <View key={row.merge_id} style={styles.historyRow}>
                <Text style={styles.historyText} numberOfLines={2}>
                  {t('history.row', { names, date: money.formatDate(row.created_at.slice(0, 10)) })}
                </Text>
                <Pressable
                  onPress={() => void onUndo(row.merge_id)}
                  disabled={undoing}
                  accessibilityRole="button"
                  accessibilityLabel={t('history.undoA11y', { names })}
                  accessibilityState={{ disabled: undoing }}
                  hitSlop={6}>
                  <Text style={[styles.linkText, undoing && styles.historyUndoOff]}>
                    {t('apply.undo')}
                  </Text>
                </Pressable>
              </View>
            );
          })
        )
      ) : null}
    </View>
  );
}
