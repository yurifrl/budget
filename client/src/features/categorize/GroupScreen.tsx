import { useState, useEffect, useRef } from 'react';
import { Pressable, ScrollView, Text, TextInput, View, StyleSheet, useWindowDimensions } from 'react-native';
import { useRouter, useLocalSearchParams } from 'expo-router';
import {
  budgetApi,
  useGetCategorizeSettingsQuery,
  useSetCategorizeSettingsMutation,
  usePayeeGroupsQuery,
  useSubmitGroupMutation,
  useUndoGroupStepMutation,
} from '@/budget/data/api';
import { milliToCents } from '@/budget/data/mapping';
import { useAppDispatch, useAppSelector } from '@/state/hooks';
import { selectActiveBudgetId } from '@/state/ui';
import { useBudgetModel } from '@/state/useBudgetModel';
import { useBudgetShell } from '@/shell/context';
import { TransferToast } from '@/features/transfers';
import { useMoneyFormat } from '@/ui/moneyFormat';
import { colors } from '@/ui/theme';
import { Glyph, Merchant, Action, r, Sheet } from '@/ui/ReviewControls';
import { apiErrorMessage } from '@/platform/api/baseQuery';
import { TransfersView } from './TransfersView';
import { useTransferPayees } from './useTransferPayees';
import { thresholdLabel, thresholdPercent, thresholdFromX } from './page.logic';
import { ConfidencePercent } from './CategorizeBits';
import { Editor } from './ReviewEditor';
import { exact, type Draft } from './review.logic';
import { t } from './i18n';

export function TransferReviewScreen() {
  const id = useAppSelector(selectActiveBudgetId);
  const { budget } = useBudgetModel();
  const transfers = useTransferPayees({ budgetId: id, active: true });
  const router = useRouter();
  const shell = useBudgetShell();
  return (
    <View style={[r.flex, { backgroundColor: colors.bg, paddingTop: shell.isDesktop ? 0 : shell.contentTopPad }]}>
      <ScrollView contentContainerStyle={{ padding: shell.isPhone ? 14 : 26, gap: 20 }}>
        <View style={r.wrap}>
          <Action
            icon="arrow-left"
            label={t('screen.title')}
            iconOnly={shell.isPhone}
            onPress={() => router.navigate('/categorize')}
          />
          <Text style={r.title}>{t('view.transfers')}</Text>
        </View>
        <TransfersView transfers={transfers} accounts={budget?.accounts ?? []} />
        <TransferToast toast={transfers.toast} />
      </ScrollView>
    </View>
  );
}
export function GroupScreen() {
  const id = useAppSelector(selectActiveBudgetId);
  return id ? <Groups key={id} budgetId={id} /> : null;
}
function Groups({ budgetId }: { budgetId: string }) {
  const { entry } = useLocalSearchParams<{ entry?: string }>();
  const { budget } = useBudgetModel();
  const opened = useRef<string | undefined>(undefined);
  const router = useRouter(),
    shell = useBudgetShell(),
    dispatch = useAppDispatch();
  const mobile = useWindowDimensions().width < 970;
  const { formatMoney } = useMoneyFormat();
  const [saved, save] = useState<Record<string, Draft>>({});
  const [selection, choose] = useState<string | null>(null);
  const [search, filter] = useState(''),
    [limit, more] = useState(60);
  const [confirm, setConfirm] = useState(false);
  const [dismissed, hide] = useState<string[]>([]);
  const [poll, setPoll] = useState(false),
    [message, report] = useState('');
  const [undo, undoState] = useUndoGroupStepMutation();
  const [submit, mutation] = useSubmitGroupMutation();
  const query = usePayeeGroupsQuery(
    { budgetId },
    { pollingInterval: poll ? 1800 : 0, refetchOnMountOrArgChange: true },
  );
  const settings = useGetCategorizeSettingsQuery({ budgetId });
  const [write, writeState] = useSetCategorizeSettingsMutation();
  const threshold = settings.data?.confidence_threshold ?? 0.8;
  const data = query.currentData;
  const working = data?.status === 'queued' || data?.status === 'running';
  const pending = useRef<{ id: string; key: string; action: string; signature?: string } | null>(null);
  useEffect(() => {
    if (working) {
      setPoll(true);
      return;
    }
    if (!poll || query.isFetching || !data) return;
    const job = pending.current;
    if (job && job.action === 'apply' && data.status === 'succeeded' && data.run_id !== job.id) return;
    pending.current = null;
    setPoll(false);
    if (!job) return;
    if (data.status !== 'succeeded') {
      report(t('group.failed'));
      return;
    }
    if (job.action === 'apply') {
      report(t('group.ready'));
      save((prev) => {
        const next = { ...prev };
        delete next[job.key];
        return next;
      });
      choose(null);
      dispatch(
        budgetApi.util.invalidateTags([
          { type: 'Transactions', id: budgetId },
          { type: 'Payees', id: budgetId },
        ]),
      );
    } else if (job.signature) {
      const result = data.suggestions[0];
      if (!result) {
        report(t('review.empty'));
        return;
      }
      save((prev) => {
        const draft = prev[job.key];
        if (!draft || JSON.stringify([draft.name, draft.rules]) !== job.signature) return prev;
        return {
          ...prev,
          [job.key]: { ...draft, category_id: result.category_id, category_confidence: result.category_confidence },
        };
      });
    } else {
      choose(null);
      hide([]);
      if (!data.suggestions.some((g) => (g.confidence ?? 1) >= threshold)) report(t('review.empty'));
    }
  }, [working, poll, query.isFetching, data, budgetId, dispatch, threshold]);
  const send = async (input: Parameters<typeof submit>[0], key: string) => {
    try {
      report('');
      const { run_id } = await submit(input).unwrap();
      pending.current = {
        id: run_id,
        key,
        action: input.action,
        signature: input.selection ? JSON.stringify([input.selection.name, input.selection.rules]) : undefined,
      };
      void query.refetch();
      setPoll(true);
    } catch (e) {
      report(apiErrorMessage(e, t('group.failed')));
    }
  };
  useEffect(() => {
    if (!entry || opened.current === entry || !budget) return;
    const ids = new Set(entry.split(','));
    const payments = budget.transactions.filter((tx) => ids.has(tx.id));
    if (!payments.length) return;
    opened.current = entry;
    const key = 'entry:' + entry;
    const rules = [...new Set(payments.map((tx) => tx.bankText || tx.payee).filter(Boolean))].map(exact);
    save((prev) => ({
      ...prev,
      [key]: {
        name:
          (payments[0].counterpartyName &&
          payments.every((tx) => tx.counterpartyKey && tx.counterpartyKey === payments[0].counterpartyKey) &&
          rules.length > 1
            ? payments[0].counterpartyName
            : payments[0].payee) ||
          rules[0]?.condition ||
          '',
        rules,
        entryIds: [...ids],
      },
    }));
    choose(key);
  }, [entry, budget]);
  const busy = working || poll || mutation.isLoading;
  const cards = new Map<string, Draft>();
  for (const g of data?.suggestions ?? []) {
    if ((g.confidence ?? 1) < threshold || dismissed.includes(g.name)) continue;
    cards.set('ai:' + g.name, { ...g, ai: true });
  }
  for (const [key, d] of Object.entries(saved)) cards.set(key, d);
  const draftNames = new Set(Object.values(saved).map((d) => d.name));
  const byName = new Map((data?.groups ?? []).map((g) => [g.name.toLowerCase(), g]));
  for (const g of data?.groups ?? []) {
    if (draftNames.has(g.name)) continue;
    const k = g.id ?? 'name:' + g.name;
    if (!cards.has(k))
      cards.set(k, { name: g.name, rules: [exact(g.name)], members: [g.name], category_id: g.default_category_id });
  }
  const list = [...cards].filter(([, g]) =>
    [g.name, ...g.rules.map((r) => r.condition)].join(' ').toLowerCase().includes(search.trim().toLowerCase()),
  );
  const current = selection ?? (!mobile ? list[0]?.[0] : undefined);
  const draft = current ? cards.get(current) : undefined;
  const total = data?.groups.reduce((s, g) => s + g.count, 0) ?? 0;
  function start(d: Draft = { name: '', rules: [exact('')] }) {
    const key = 'draft:' + Date.now();
    save((prev) => ({ ...prev, [key]: d }));
    choose(key);
  }
  const back = () => {
    choose(null);
    if (entry) {
      opened.current = undefined;
      router.setParams({ entry: undefined });
    }
  };
  const run = (
    <Action active label={t('group.ask')} icon="creation" disabled={busy || !total} onPress={() => setConfirm(true)} />
  );
  return (
    <View style={[r.flex, { backgroundColor: colors.bg, paddingTop: shell.isDesktop ? 0 : shell.contentTopPad }]}>
      <View style={[r.flex, { padding: mobile ? 13 : 22, gap: mobile ? 11 : 15 }]}>
        {mobile && draft ? (
          <View style={r.inline}>
            <Action icon="chevron-left" label={t('group.back')} iconOnly onPress={back} />
            <Text style={[r.heading, r.flex]}>{draft.origin ? t('review.split') : t('group.merge')}</Text>
            {run}
          </View>
        ) : (
          <>
            <View style={r.wrap}>
              <Text style={[r.title, r.flex]}>{t('screen.title')}</Text>
              <Action
                icon="swap-horizontal"
                label={t('view.transfers')}
                onPress={() => router.push('/transfers' as never)}
              />
              {!mobile && <Action active label={t('group.new')} icon="plus" onPress={() => start()} />}
            </View>
            <View style={[r.panel, r.inline, { padding: mobile ? 12 : 16, gap: mobile ? 12 : 24 }]}>
              <View style={[r.flex, { gap: 4 }]}>
                <Text style={r.eyebrow}>{t('header.threshold')}</Text>
                <View style={r.inline}>
                  <ThresholdSlider
                    value={threshold}
                    disabled={!settings.data || writeState.isLoading}
                    onChange={(confidenceThreshold) =>
                      void write({ budgetId, confidenceThreshold })
                        .unwrap()
                        .catch(() => report(t('header.error')))
                    }
                  />
                  <Text style={r.sub}>{thresholdLabel(threshold)}</Text>
                </View>
              </View>
              {!mobile && (
                <View style={{ borderLeftWidth: 1, borderColor: colors.reviewLine, paddingLeft: 22 }}>
                  <Text style={r.eyebrow}>{t('review.queue')}</Text>
                  <Text style={r.heading}>{total}</Text>
                </View>
              )}
              {run}
            </View>
          </>
        )}
        {busy || message || query.isError ? (
          <View style={r.inline}>
            <Text style={[r.note, r.flex]}>
              {busy
                ? pending.current?.action === 'suggest'
                  ? t('review.working')
                  : t('group.busy')
                : query.isError
                  ? t('group.failed')
                  : message}
            </Text>
            {query.isError && <Action label={t('transferPayee.retry')} onPress={() => void query.refetch()} />}
            {data?.run_id && message === t('group.ready') && (
              <Action
                label={t('undo')}
                icon="undo"
                disabled={undoState.isLoading}
                onPress={() =>
                  void undo({ budget_id: budgetId, run_id: data.run_id! })
                    .unwrap()
                    .then(
                      (x) => report(t('undo.done', { count: x.restored })),
                      (e) => report(apiErrorMessage(e, t('group.failed'))),
                    )
                }
              />
            )}
          </View>
        ) : null}
        <View style={[r.flex, { flexDirection: 'row', gap: 14 }]}>
          {(!mobile || !draft) && (
            <View style={mobile ? [r.flex, r.stack] : [r.panel, { width: '29%', padding: 13 }]}>
              <View style={r.inline}>
                <Text style={[r.heading, r.flex]}>{t('group.groups')}</Text>
                <Text style={r.note}>{list.length}</Text>
              </View>
              <View style={[r.field, r.inline]}>
                <Glyph name="magnify" />
                <TextInput
                  style={[r.flex, { color: colors.text, fontSize: 15 }]}
                  placeholderTextColor={colors.muted}
                  placeholder={t('group.search')}
                  accessibilityLabel={t('group.search')}
                  value={search}
                  onChangeText={filter}
                />
              </View>
              {mobile && <Action active icon="plus" label={t('group.new')} onPress={() => start()} />}
              <ScrollView contentContainerStyle={{ gap: 10, paddingBottom: 18 }} keyboardShouldPersistTaps="handled">
                {list.slice(0, limit).map(([key, g]) => {
                  const members =
                    g.summary?.members ??
                    g.members ??
                    g.rules.filter((x) => x.match_type === 'is').map((x) => x.condition);
                  const rows = members.map((m) => byName.get(m.toLowerCase())).filter((row) => row !== undefined);
                  const count = g.summary?.count ?? rows.reduce((s, r) => s + r.count, 0);
                  const amount = g.summary?.amount ?? rows.reduce((s, r) => s + (r.total ?? 0), 0);
                  const category = data?.categories.find((cat) => cat.id === (g.chosen || g.category_id))?.label;
                  return (
                    <Pressable
                      accessibilityRole="button"
                      key={key}
                      onPress={() => choose(key)}
                      style={({ pressed }) => [
                        r.item,
                        { gap: 7, padding: mobile ? 16 : 12 },
                        (pressed || current === key) && r.selected,
                      ]}
                    >
                      <View style={r.inline}>
                        <Merchant name={g.name} size={mobile ? 29 : 23} />
                        <View style={[r.flex, { gap: 5 }]}>
                          <View style={r.wrap}>
                            <Text numberOfLines={2} style={[r.sub, r.flex, { minWidth: 80 }]}>
                              {g.name || t('group.new')}
                            </Text>
                            {g.ai || saved[key] ? (
                              <View style={[r.inline, { gap: 4 }]}>
                                <Glyph
                                  name={g.ai ? 'creation' : 'pencil-outline'}
                                  color={colors.violetLight}
                                  size={15}
                                />
                                <Text style={{ color: colors.violetLight, fontSize: 12 }}>
                                  {g.ai ? t('review.jev') : t('review.draft')}
                                </Text>
                              </View>
                            ) : null}
                          </View>
                          <View style={r.wrap}>
                            <Text style={r.note}>
                              {members.length > 1 ? members.length + ' ' + t('review.members') + ' · ' : ''}
                              {t('group.payments', { count: count })}
                            </Text>
                            {g.confidence != null && <ConfidencePercent confidence={g.confidence} />}
                          </View>
                          {count > 0 && <Text style={r.amount}>{formatMoney(milliToCents(Math.abs(amount)))}</Text>}
                          {category && (
                            <Text style={r.note}>
                              {g.ai ? t('review.suggested') : t('group.category')} · {category}
                            </Text>
                          )}
                          {members.length > 1 && (
                            <View style={r.wrap}>
                              {members.slice(0, 3).map((m) => (
                                <Text
                                  key={m}
                                  style={[
                                    r.note,
                                    {
                                      borderWidth: 1,
                                      borderColor: colors.reviewLine,
                                      paddingHorizontal: 7,
                                      borderRadius: 10,
                                    },
                                  ]}
                                >
                                  {m}
                                </Text>
                              ))}
                            </View>
                          )}
                        </View>
                        {mobile && <Glyph name="chevron-right" />}
                      </View>
                    </Pressable>
                  );
                })}
                {list.length > limit && <Action label={t('group.more')} onPress={() => more(limit + 60)} />}
                {!list.length && <Text style={r.note}>{query.isLoading ? t('queue.loading') : t('group.empty')}</Text>}
              </ScrollView>
            </View>
          )}
          {draft && current && data ? (
            <Editor
              key={current + (undoState.fulfilledTimeStamp ?? '')}
              initial={draft}
              budgetId={budgetId}
              mobile={mobile}
              busy={busy}
              threshold={threshold}
              remember={(d) => {
                choose(current);
                save((prev) => ({ ...prev, [current]: d }));
              }}
              split={start}
              dismiss={() => {
                hide([...dismissed, draft.name]);
                save((prev) => {
                  const next = { ...prev };
                  delete next[current];
                  return next;
                });
                back();
              }}
              suggest={(selection) => {
                save((prev) => ({ ...prev, [current]: draft }));
                void send({ budget_id: budgetId, action: 'suggest', selection }, current);
              }}
              apply={(args) => void send({ budget_id: budgetId, action: 'apply', draft: args }, current)}
            />
          ) : !mobile ? (
            <View style={[r.flex, r.panel, r.center]}>
              <Glyph name="check-circle-outline" color={colors.mint} size={38} />
              <Text style={r.heading}>{query.isLoading ? t('queue.loading') : t('group.empty')}</Text>
            </View>
          ) : null}
        </View>
      </View>
      {confirm && (
        <Sheet
          title={t('group.ask')}
          close={() => setConfirm(false)}
          footer={
            <View style={r.inline}>
              <Action fill label={t('review.cancel')} onPress={() => setConfirm(false)} />
              <Action
                fill
                active
                icon="creation"
                label={t('group.ask')}
                onPress={() => {
                  setConfirm(false);
                  void send({ action: 'suggest', budget_id: budgetId }, '');
                }}
              />
            </View>
          }
        >
          <Text style={r.sub}>{t('review.confirm')}</Text>
          <Text style={r.note}>
            {t('queue.left', { count: total })} · {thresholdLabel(threshold)}
          </Text>
        </Sheet>
      )}
    </View>
  );
}
function ThresholdSlider({
  value,
  onChange,
  disabled,
}: {
  value: number;
  onChange: (value: number) => void;
  disabled?: boolean;
}) {
  const [width, setWidth] = useState(0);
  const [draft, setDraft] = useState<number | null>(null);
  const shown = draft ?? value;
  const percent = thresholdPercent(shown);
  const from = (x: number) => thresholdFromX(x, width);
  return (
    <View
      style={styles.sliderTouch}
      onLayout={(e) => setWidth(e.nativeEvent.layout.width)}
      onStartShouldSetResponder={() => !disabled}
      onMoveShouldSetResponder={() => !disabled}
      onResponderGrant={(e) => setDraft(from(e.nativeEvent.locationX))}
      onResponderMove={(e) => setDraft(from(e.nativeEvent.locationX))}
      onResponderRelease={(e) => {
        const next = from(e.nativeEvent.locationX);
        setDraft(null);
        onChange(next);
      }}
      accessibilityRole="adjustable"
      accessibilityLabel={t('header.thresholdLabel')}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={percent}
      accessibilityValue={{ min: 0, max: 100, now: percent }}
      accessibilityActions={[{ name: 'increment' }, { name: 'decrement' }]}
      onAccessibilityAction={(e) => {
        if (disabled) return;
        const step = e.nativeEvent.actionName === 'increment' ? 0.05 : -0.05;
        onChange(Math.round(Math.max(0, Math.min(1, value + step)) * 100) / 100);
      }}
    >
      <View pointerEvents="none" style={styles.track}>
        <View style={[styles.fill, { width: `${percent}%` }]} />
      </View>
      <View pointerEvents="none" style={[styles.knob, { left: `${percent}%` }]} />
    </View>
  );
}

const styles = StyleSheet.create({
  sliderTouch: { flex: 1, height: 26, justifyContent: 'center' },
  track: { height: 6, borderRadius: 3, backgroundColor: colors.border2, overflow: 'hidden' },
  fill: { height: 6, borderRadius: 3, backgroundColor: colors.indigo2 },
  knob: {
    position: 'absolute',
    width: 14,
    height: 14,
    borderRadius: 7,
    backgroundColor: colors.indigo3,
    borderWidth: 2,
    borderColor: colors.card,
    transform: [{ translateX: -7 }],
  },
});
