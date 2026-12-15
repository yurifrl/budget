/**
 * The question asked when the Categorize page goes away (in-app navigation, a
 * budget switch) with rows still in its "Leaving uncategorized" strip. It lives
 * in the shell, which outlives the page: Send and leave, Keep them and leave
 * (they are not sent and come back next visit), or Stay (back to the page on
 * the tab, and Transfers account, it was left on; rows in the strip again). Closing or reloading the tab never reaches this prompt:
 * nothing is sent then, and the strip says so.
 */

import { useGlobalSearchParams, usePathname, useRouter } from 'expo-router';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { StyleSheet, Text, View } from 'react-native';

import { budgetApi, useGetBudgetsQuery } from '@/budget/data/api';
import { useAppDispatch, useAppSelector } from '@/state/hooks';
import { switchBudget } from '@/state/thunks';
import { selectActiveBudgetId } from '@/state/ui';
import { GhostButton, IndigoButton, OverlaySheet } from '@/ui/bits';
import { colors } from '@/ui/theme';

import { t } from './i18n';
import { sendEntries } from './leave.logic';
import { leaveStore, onCategorizeRoute } from './leave.store';
import { categorizeReturnHref } from './tabs.logic';

export function CategorizeLeavePrompt() {
  const { held } = useSyncExternalStore(leaveStore.subscribe, leaveStore.getState, leaveStore.getState);
  const dispatch = useAppDispatch();
  const router = useRouter();
  const activeBudgetId = useAppSelector(selectActiveBudgetId);
  const pathname = usePathname();
  const { with: withAccount } = useGlobalSearchParams<{ with?: string }>();
  const [sending, setSending] = useState(false);
  const [failedCount, setFailedCount] = useState(0);
  const [sentCount, setSentCount] = useState(0);
  const [droppedCount, setDroppedCount] = useState(0);
  const budgets = useGetBudgetsQuery();
  const budgetName = budgets.data?.find((b) => b.id === held?.budgetId)?.name ?? '';

  const count = held?.entries.length ?? 0;

  // The last URL of the page (tab and Transfers account), so Stay goes back to it.
  const returnHref = useRef('/categorize');
  useEffect(() => {
    if (onCategorizeRoute(pathname)) {
      returnHref.current = categorizeReturnHref(pathname, typeof withAccount === 'string' ? withAccount : null);
    }
  }, [pathname, withAccount]);

  // The route or the active budget moved away from the page the rows were taken on.
  useEffect(() => {
    leaveStore.holdIfLeft({ onCategorize: onCategorizeRoute(pathname), activeBudgetId });
  }, [pathname, activeBudgetId]);

  const sendAndLeave = async () => {
    if (!held || sending) return;
    setSending(true);
    const { sent, dropped, retry } = await sendEntries(held.entries, (transactionId) =>
      dispatch(budgetApi.endpoints.skipCategorize.initiate({ budgetId: held.budgetId, transactionId })).unwrap(),
    );
    setSending(false);
    setFailedCount(retry.length);
    setDroppedCount(dropped.length);
    // A full success starts the next failure line from zero.
    setSentCount((n) => (retry.length === 0 ? 0 : n + sent.length));
    // What was sent, and what the server refuses for good, leaves the prompt and the page's strip;
    // only what may pass (network, 5xx) stays for another try.
    leaveStore.settle('sent', [...sent, ...dropped].map((entry) => entry.item.transactionId));
  };

  const resetResult = () => {
    setFailedCount(0);
    setSentCount(0);
    setDroppedCount(0);
  };

  const keepAndLeave = () => {
    if (sending) return;
    resetResult();
    if (held) leaveStore.settle('discard', held.entries.map((entry) => entry.item.transactionId));
  };

  const stay = () => {
    if (sending) return;
    resetResult();
    const stayed = leaveStore.stay();
    if (!stayed) return;
    if (stayed.budgetId !== activeBudgetId) void dispatch(switchBudget(stayed.budgetId));
    // Back to the page (a stacked screen on top of it just closes; another tab brings it forward).
    router.navigate(returnHref.current as never);
  };

  return (
    <OverlaySheet visible={held !== null} onClose={stay}>
      <Text style={styles.title}>{t('leave.title')}</Text>
      <Text style={styles.body}>{t('leave.body', { count, budget: budgetName })}</Text>
      {sending ? <Text style={styles.body}>{t('leave.sending')}</Text> : null}
      {failedCount > 0 && !sending ? (
        <Text style={styles.error}>
          {sentCount > 0 ? `${t('leave.sentSoFar', { count: sentCount })} ` : ''}
          {t('leave.sendFailed', { count: failedCount })}
          {droppedCount > 0 ? ` ${t('leave.droppedNote', { count: droppedCount })}` : ''}
        </Text>
      ) : null}
      <View style={styles.actions}>
        <GhostButton label={t('leave.stay')} onPress={stay} disabled={sending} />
        <GhostButton label={t('leave.keep')} onPress={keepAndLeave} disabled={sending} />
        <IndigoButton label={t('leave.send')} onPress={() => void sendAndLeave()} disabled={sending} />
      </View>
    </OverlaySheet>
  );
}

const styles = StyleSheet.create({
  title: { color: colors.text, fontSize: 17, fontWeight: '800', paddingHorizontal: 10, paddingTop: 10 },
  body: { color: colors.muted, fontSize: 13, lineHeight: 19, paddingHorizontal: 10, paddingVertical: 6 },
  error: { color: colors.redFg, fontSize: 12.5, paddingHorizontal: 10, paddingBottom: 6 },
  actions: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'flex-end', gap: 10, padding: 10 },
});
