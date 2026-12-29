/** The directory is shared by /payees and the register's Manage Payees sheet. */
import { useRouter } from 'expo-router';
import { useState } from 'react';
import { Text, View, useWindowDimensions } from 'react-native';
import { tCommon } from '@shared/i18n/common';
import { useBudgetShell } from '@/shell/context';
import { Action, Sheet, r } from '@/ui/ReviewControls';
import { GroupNotice } from '@/features/categorize';
import { t } from './i18n';
import { MergeDialog } from './MergeDialog';
import { PayeeDetailPane } from './PayeeDetailPane';
import { PayeeListPane } from './PayeeListPane';
import { PayeeSelectionBar } from './PayeeSelectionBar';
import { styles } from './styles';
import { UnconvertedRulesNotice } from './UnconvertedRules';
import { usePayeeAdmin } from './usePayeeAdmin';
import { useApplyUndo } from './useApplyUndo';

export function ManagePayeesBody({ contentTopPad = 0, onClose }: { contentTopPad?: number; onClose?: () => void }) {
  const narrow = useWindowDimensions().width < (onClose ? 990 : 960);
  const admin = usePayeeAdmin(!narrow);
  const router = useRouter();
  const undo = useApplyUndo(admin.budgetId);
  const { review, selectedPayees, selectedCount: count, error, groups } = admin;
  const [confirm, setConfirm] = useState(false);
  const missing = selectedPayees.some((p) => !p.transaction_count);
  const blocked = review.busy || count > 100 || count === 1 || missing || (!count && groups.rawCount < 2);
  const hint = count > 100 ? t('directory.limit') : missing ? t('directory.noActivity') : review.message;
  const detailOnly = narrow && !!admin.selected;
  return (
    <View style={[styles.screen, narrow && { padding: 12 }, contentTopPad > 0 && { paddingTop: contentTopPad }]}>
      <View style={r.inline}>
        {detailOnly ? (
          <Action icon="chevron-left" label={t('screen.back')} iconOnly onPress={admin.clearSelected} />
        ) : null}
        <View style={[r.flex, { gap: 3 }]}>
          <Text style={narrow ? r.heading : r.title}>{t('screen.title')}</Text>
          {!narrow && (
            <Text style={r.note}>
              {groups.rawCount} {t('directory.raw')} · {groups.consolidatedCount} {t('directory.consolidated')} ·{' '}
              {t('directory.pending', { count: groups.pendingCount })}
            </Text>
          )}
        </View>
        {!onClose && (
          <Action
            icon="tag-outline"
            iconOnly={narrow}
            label={t('directory.categorize')}
            disabled={detailOnly && !admin.canCategorize}
            onPress={() =>
              router.push(
                admin.canCategorize && admin.selectedId
                  ? { pathname: '/categorize', params: { payee: admin.selectedId } }
                  : '/categorize',
              )
            }
          />
        )}
        {!detailOnly && (
          <Action
            icon="creation"
            active
            disabled={blocked}
            label={count ? t('directory.askSelected', { count }) : t('directory.prompt')}
            onPress={() => setConfirm(true)}
          />
        )}
        {onClose && <Action icon="close" iconOnly label={tCommon('close')} onPress={onClose} />}
      </View>
      {error && (
        <Text style={styles.error} accessibilityRole="alert">
          {error}
        </Text>
      )}
      <GroupNotice
        text={hint}
        busy={review.busy}
        failed={review.failed}
        retry={review.retry}
        dismiss={hint === review.message ? review.clearMessage : undefined}
      >
        {review.undoLast && (
          <Action label={t('apply.undo')} icon="undo" small disabled={review.undoing} onPress={review.undoLast} />
        )}
      </GroupNotice>
      {!detailOnly && <UnconvertedRulesNotice budgetId={admin.budgetId} onOpenPayee={admin.selectById} />}
      <View style={styles.body}>
        {!detailOnly && <PayeeListPane admin={admin} fill={narrow} />}
        {(!narrow || admin.selected) && (
          <PayeeDetailPane key={admin.selectedId} admin={admin} onApplied={undo.show} onRemoved={undo.showRemoved} />
        )}
      </View>
      {undo.node}
      {admin.mergeUndo.node}
      {count >= 2 && !detailOnly && (
        <PayeeSelectionBar
          count={count}
          bottom={14}
          onMerge={admin.openSelectionMerge}
          onClear={admin.selection.clear}
        />
      )}
      {admin.mergeDialog && (
        <MergeDialog
          key={admin.mergeDialog.payees.map((p) => p.id).join(',')}
          payees={admin.mergeDialog.payees}
          candidates={admin.mergeDialog.candidates}
          categories={review.categories}
          error={admin.mergeError}
          busy={admin.mergeBusy}
          onConfirm={(request) => void admin.doMerge(request)}
          onCancel={admin.cancelMerge}
        />
      )}
      {confirm && (
        <Sheet
          title={t('directory.ask')}
          close={() => setConfirm(false)}
          footer={
            <View style={r.inline}>
              <Action fill label={tCommon('cancel')} onPress={() => setConfirm(false)} />
              <Action
                fill
                active
                icon="creation"
                label={count ? t('directory.askSelected', { count }) : t('directory.prompt')}
                disabled={blocked}
                onPress={() => {
                  setConfirm(false);
                  admin.askJev();
                }}
              />
            </View>
          }
        >
          <Text style={r.note}>{count ? t('directory.askThese') : t('directory.askAll')}</Text>
          {selectedPayees.map((p) => (
            <Text key={p.id} style={r.bold}>
              {p.name}
            </Text>
          ))}
        </Sheet>
      )}
    </View>
  );
}

export function ManagePayeesScreen() {
  const shell = useBudgetShell();
  return <ManagePayeesBody contentTopPad={shell.isDesktop ? 0 : shell.contentTopPad} />;
}
