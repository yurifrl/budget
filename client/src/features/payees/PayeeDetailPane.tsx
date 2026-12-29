import { Pressable, ScrollView, Text, TextInput, View, useWindowDimensions } from 'react-native';

import { tCommon } from '@shared/i18n/common';

import { useMoneyFormat } from '@/ui/moneyFormat';
import { PayeeDot } from '@/features/categorize';
import { r } from '@/ui/ReviewControls';
import { displaySystemName } from '@/domain/systemNames';
import { t } from './i18n';
import { activityLine } from './payees.logic';
import { PayeeAnswerCard } from './PayeeAnswerCard';
import { PayeeTxnsPane } from './PayeeTxnsPane';
import { styles } from './styles';
import type { PayeeAdmin } from './usePayeeAdmin';
import type { RenameRuleApplyResult } from '@/budget/data/api';
import { RenamingCard } from './RenamingCard';
import type { SavedRule } from './renameRules.logic';
import { TransferPayeeDetail } from './TransferPayeeDetail';

/**
 * Right pane: the selected payee's details (rename, activity, its standing
 * answer, renaming rules, hide / merge / delete), the merge prompt while it is
 * open, or the read-only view of an account's transfer payee.
 */
export function PayeeDetailPane({
  admin,
  onApplied,
  onRemoved,
}: {
  admin: PayeeAdmin;
  onApplied: (result: RenameRuleApplyResult) => void;
  onRemoved: (rule: Pick<SavedRule, 'match_type' | 'condition'>, restore: () => Promise<void>) => void;
}) {
  const money = useMoneyFormat();
  // Leave room under the content for the undo toast.
  const narrow = useWindowDimensions().width < 700;
  const {
    budgetId,
    selected,
    mergeCandidates,
    nameDraft,
    editName,
    commitRename,
    nameError,
    showTxns,
    setShowTxns,
    closedIds,
    toggleHidden,
    openMerge,
    tryDelete,
  } = admin;
  const pending = selected && admin.groups.pending.get(selected.id);
  return (
    <ScrollView
      testID="payee-directory-detail"
      style={[r.panel, r.paneScroll, { padding: 0 }]}
      contentContainerStyle={[styles.detailContent, narrow && styles.phoneBottom]}
    >
      {!selected ? (
        <Text style={styles.empty}>{t('detail.empty')}</Text>
      ) : selected.transfer_account_id !== null ? (
        <TransferPayeeDetail
          budgetId={budgetId}
          payee={selected}
          accountClosed={closedIds.has(selected.transfer_account_id)}
          onApplied={onApplied}
          onRemoved={onRemoved}
        />
      ) : (
        <>
          <View style={[r.inline, { paddingBottom: 12 }]}>
            <PayeeDot name={selected.name} size={40} />
            <View style={r.flex}>
              <Text style={r.heading}>{displaySystemName(selected.name)}</Text>
              <Text style={r.note}>
                {selected.consolidated_source === 'jev'
                  ? t('directory.byJev')
                  : selected.consolidated_source
                    ? t('directory.byUser')
                    : t('directory.raw')}
                {pending ? ' · ' + t('directory.pending', { count: pending }) : ''}
              </Text>
            </View>
          </View>
          <View style={[r.line, { paddingTop: 0 }]} />
          <Text style={styles.sectionLabel}>{t('detail.name')}</Text>
          <View style={styles.nameRow}>
            <TextInput
              value={nameDraft ?? selected.name}
              onChangeText={editName}
              // RN-web never wires `onEndEditing` (types only), so
              // blur-commit needs the web-native onBlur too. The
              // nameDraftRef guard makes multi-fire commits idempotent.
              onEndEditing={commitRename}
              onSubmitEditing={commitRename}
              onBlur={commitRename}
              style={styles.nameInput}
            />
          </View>
          {nameError ? (
            <Text style={styles.error} accessibilityRole="alert">
              {nameError}
            </Text>
          ) : null}

          <Text style={styles.sectionLabel}>{t('detail.activity')}</Text>
          <Text style={styles.activity}>{activityLine(selected, money)}</Text>

          {selected.transaction_count > 0 ? (
            <>
              <Pressable
                onPress={() => setShowTxns(!showTxns)}
                accessibilityRole="button"
                accessibilityState={{ expanded: showTxns }}
              >
                <Text style={styles.linkText}>
                  {showTxns
                    ? t('detail.hideTxns', { count: selected.transaction_count })
                    : t('detail.showTxns', { count: selected.transaction_count })}
                </Text>
              </Pressable>
              {showTxns ? <PayeeTxnsPane budgetId={budgetId} payeeId={selected.id} /> : null}
            </>
          ) : null}

          <Text style={styles.sectionLabel}>{t('detail.answer')}</Text>
          <PayeeAnswerCard key={`answer-${selected.id}`} admin={admin} payee={selected} />

          <Text style={styles.sectionLabel}>{t('detail.renaming')}</Text>
          <RenamingCard
            key={`rules-${selected.id}`}
            budgetId={budgetId}
            payee={selected}
            onApplied={onApplied}
            onRemoved={onRemoved}
          />

          <View style={styles.footerRow}>
            <Pressable onPress={() => void toggleHidden()} accessibilityRole="button">
              <Text style={styles.linkText}>{selected.hidden ? t('detail.unhide') : t('detail.hide')}</Text>
            </Pressable>
            {selected.transaction_count > 0 && mergeCandidates.length > 0 ? (
              <Pressable onPress={openMerge} accessibilityRole="button">
                <Text style={styles.linkText}>{t('detail.mergeInto')}</Text>
              </Pressable>
            ) : null}
            <Pressable onPress={tryDelete} accessibilityRole="button">
              <Text style={styles.deleteText}>{tCommon('delete')}</Text>
            </Pressable>
          </View>
        </>
      )}
    </ScrollView>
  );
}
