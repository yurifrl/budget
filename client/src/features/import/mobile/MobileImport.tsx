/**
 * The import page on phones and tablets: file, account and transactions down
 * one scrolling list, and one action pinned at the bottom.
 */

import { useRouter } from 'expo-router';
import { useCallback, useState } from 'react';
import { FlatList, Pressable, StyleSheet, Text, View } from 'react-native';

import { useBudgetShell } from '@/shell/context';
import { colors } from '@/ui/theme';
import { importButtonLabel } from '../flow/importFlow.logic';
import { ReviewHeader } from '../flow/ReviewHeader';
import { parserMessage } from '../flow/parserMessages';
import type { ImportFlow } from '../flow/useImportFlow';
import { t } from '../i18n';
import { AccountList } from './AccountList';
import { BottomBar } from './BottomBar';
import { EditRowSheet } from './EditRowSheet';
import { ChooseFileCard, FileCard } from './FileCards';
import { ImportDone } from './ImportDone';
import { MobileMapping } from './MobileMapping';
import { importBlocker } from './mobileImport.logic';
import { ReviewCard } from './ReviewCard';
import { styles as shared } from './styles';

export function MobileImport({ flow }: { flow: ImportFlow }) {
  const shell = useBudgetShell();
  const router = useRouter();
  const { account, importing, stage, drafts, review, imported, mapped, patchDraft } = flow;
  // The row being edited belongs to one file: a file shared meanwhile closes the sheet.
  const [editing, setEditing] = useState<{ index: number; of: ImportFlow['summary'] } | null>(null);
  const { summary } = flow;
  const edit = useCallback((index: number) => setEditing({ index, of: summary }), [summary]);
  const toggle = useCallback((index: number, next: boolean) => patchDraft(index, { included: next }), [patchDraft]);

  if (imported) {
    return (
      <ImportDone
        outcome={imported}
        accountName={imported.account.name}
        rulesSaved={imported.rulesSaved}
        rulesError={flow.rulesError}
        topPad={shell.contentTopPad}
        onAnother={flow.resetReview}
        onDone={() => {
          flow.resetReview();
          router.navigate({ pathname: '/accounts', params: { account: imported.account.id } });
        }}
      />
    );
  }

  const reviewing = stage === 'preview' && drafts !== null;
  const { fresh, included, showDuplicates, visible, ready } = review;
  const blocker = importBlocker({ hasAccount: account !== null, included: included.length });
  const editingRow = editing?.of === summary ? drafts?.[editing.index] : undefined;
  return (
    <View style={[styles.screen, { paddingTop: shell.contentTopPad }]}>
      <FlatList
        // Each step, and each file, starts at the top.
        key={`${stage}:${flow.fileName}`}
        data={reviewing ? visible : []}
        keyExtractor={(item) => String(item.index)}
        initialNumToRender={14}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={styles.content}
        ListHeaderComponent={<Header flow={flow} />}
        renderItem={({ item }) => (
          <ReviewCard item={item} locked={importing} onToggle={toggle} onEdit={edit} />
        )}
      />
      {reviewing && showDuplicates ? (
        <BottomBar
          label={fresh.length ? t('review.backToNew') : t('review.importAnother')}
          note={null}
          onPress={fresh.length ? () => flow.setGroup('new') : flow.resetReview}
        />
      ) : reviewing && fresh.length > 0 ? (
        <BottomBar
          label={importButtonLabel(included.length)}
          note={blocker ?? (account ? t('bar.into', { account: account.name }) : null)}
          disabled={!ready || blocker !== null}
          busy={importing}
          onPress={() => void flow.runImport()}
        />
      ) : null}
      {stage === 'mapping' && mapped ? (
        <BottomBar
          label={t('mapping.reviewButton', { count: mapped.rows.length })}
          note={mapped.rows.length === 0 ? t('mapping.needColumns') : null}
          disabled={mapped.rows.length === 0}
          onPress={flow.confirmMapping}
        />
      ) : null}
      {editing && editingRow ? (
        <EditRowSheet
          key={editing.index}
          row={editingRow}
          payees={flow.payeeOptions}
          onSave={(patch) => patchDraft(editing.index, patch)}
          onClose={() => setEditing(null)}
        />
      ) : null}
    </View>
  );
}

/** Everything above the transaction cards. */
function Header({ flow }: { flow: ImportFlow }) {
  const { stage, fileName, summary, drafts, review, issues, rules, error, importing, incomingName } = flow;
  const fileLoaded = stage !== 'pick' && fileName !== null && incomingName === null;
  return (
    <View style={styles.header}>
      <View style={styles.titleRow}>
        <Text style={styles.title} accessibilityRole="header">
          {t('screen.titleShort')}
        </Text>
        <Pressable onPress={() => flow.setPayeesOpen(true)} accessibilityRole="button" hitSlop={12}>
          <Text style={shared.link}>{t('file.managePayees')}</Text>
        </Pressable>
      </View>

      {error ? (
        <View style={shared.notice} accessibilityRole="alert">
          <Text style={shared.noticeText}>{error}</Text>
        </View>
      ) : null}

      {fileLoaded ? (
        <FileCard
          name={fileName}
          summary={summary}
          selection={review.ready ? review.totals : undefined}
          locked={importing}
          onReplace={() => void flow.chooseFile()}
        />
      ) : (
        <ChooseFileCard onPress={() => void flow.chooseFile()} incomingName={incomingName} />
      )}

      {fileLoaded && stage === 'mapping' ? <MobileMapping flow={flow} /> : null}

      {fileLoaded && stage === 'preview' && drafts ? (
        <>
          {issues.length > 0 ? (
            <View style={shared.warn}>
              <Text style={shared.warnText}>{t('file.issues', { count: issues.length })}</Text>
              {issues.slice(0, 3).map((line, i) => (
                <Text key={i} style={shared.warnText} numberOfLines={2}>
                  {parserMessage(line)}
                </Text>
              ))}
            </View>
          ) : null}
          <AccountList accounts={flow.accounts.data} selected={flow.account} locked={importing} onPick={flow.pickAccount} />
          <ReviewHeader flow={flow} />
          {review.ready && !review.showDuplicates && rules.length > 0 ? (
            <Text style={shared.sub}>{t('rules.note', { count: rules.length })}</Text>
          ) : null}
        </>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  content: { paddingHorizontal: 16, paddingBottom: 24, width: '100%', maxWidth: 672, alignSelf: 'center' },
  header: { gap: 16, paddingTop: 14, paddingBottom: 10 },
  titleRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 14 },
  title: { color: colors.text, fontSize: 23, fontWeight: '700', flexShrink: 1 },
});
