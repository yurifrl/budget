import { type ReactNode, useEffect, useMemo, useState } from 'react';
import {
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  useWindowDimensions,
  View,
} from 'react-native';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { groupDraft, type GroupDraft, type groupQueue, type previewGroup } from '@shared/contracts/categorize';
import type { OperationOutput } from '@shared/operation-contract';
import { payeeRuleMatchTypes } from '@shared/domain/payee-rule-match';
import {
  budgetApi,
  useUndoGroupStepMutation,
  usePayeeGroupsQuery,
  usePreviewGroupMutation,
  useSubmitGroupMutation,
} from '@/budget/data/api';
import { milliToCents } from '@/budget/data/mapping';
import { useAppDispatch, useAppSelector } from '@/state/hooks';
import { selectActiveBudgetId } from '@/state/ui';
import { useBudgetModel } from '@/state/useBudgetModel';
import { TransferToast } from '@/features/transfers';
import { colors } from '@/ui/theme';
import { useMoneyFormat } from '@/ui/moneyFormat';
import { apiErrorMessage } from '@/platform/api/baseQuery';
import { CategoryPicker, PayeeDot } from './CategorizeBits';
import { TransfersView } from './TransfersView';
import { useTransferPayees } from './useTransferPayees';
import { t } from './i18n';
import { metadataEntries } from './transferPayees.logic';

type Queue = OperationOutput<typeof groupQueue>;
type Preview = OperationOutput<typeof previewGroup>;
type Rule = GroupDraft['rules'][number];
type Draft = Pick<GroupDraft, 'name' | 'rules'> & { category_id?: string | null; ai?: boolean };
const exact = (condition: string): Rule => ({ match_type: 'is', condition, weight: 0 });
function Button({
  label,
  onPress,
  active = false,
  disabled = false,
}: {
  label: string;
  onPress: () => void;
  active?: boolean;
  disabled?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      disabled={disabled}
      onPress={onPress}
      style={[s.btn, active && s.active, disabled && s.dim]}
    >
      <Text style={s.bold}>{label}</Text>
    </Pressable>
  );
}
function ReviewPage({ mobile, children }: { mobile: boolean; children: ReactNode }) {
  return (
    <View style={[s.page, mobile && { paddingTop: 48 }]}>
      <ScrollView contentContainerStyle={s.body} keyboardShouldPersistTaps="handled">
        {children}
      </ScrollView>
    </View>
  );
}

export function TransferReviewScreen() {
  const budgetId = useAppSelector(selectActiveBudgetId);
  const { budget } = useBudgetModel();
  const mobile = useWindowDimensions().width < 780;
  const transfers = useTransferPayees({ budgetId, active: true });
  return (
    <ReviewPage mobile={mobile}>
      <Text style={s.title}>{t('view.transfers')}</Text>
      <TransfersView transfers={transfers} accounts={budget?.accounts ?? []} />
      <TransferToast toast={transfers.toast} />
    </ReviewPage>
  );
}
export function GroupScreen() {
  const id = useAppSelector(selectActiveBudgetId);
  return id ? <Groups key={id} budgetId={id} /> : null;
}
function Groups({ budgetId }: { budgetId: string }) {
  const router = useRouter();
  const { source } = useLocalSearchParams<{ source?: string }>();
  const mobile = useWindowDimensions().width < 780;
  const dispatch = useAppDispatch();
  const [search, setSearch] = useState('');
  const [limit, setLimit] = useState(60);
  const [draft, setDraft] = useState<Draft | null>(source ? { name: source, rules: [exact(source)] } : null);
  const [poll, setPoll] = useState(false);
  const [message, setMessage] = useState('');
  const [undo, undoState] = useUndoGroupStepMutation();
  const [submit, mutation] = useSubmitGroupMutation();
  const query = usePayeeGroupsQuery({ budgetId }, { pollingInterval: poll ? 2000 : 0 });
  const data = query.data;
  const working = data?.status === 'running' || data?.status === 'queued';
  useEffect(() => {
    if (working) {
      setPoll(true);
      return;
    }
    if (!poll || query.isFetching || !data) return;
    setPoll(false);
    setMessage(data.status === 'succeeded' ? t('group.ready') : t('group.failed'));
    dispatch(
      budgetApi.util.invalidateTags([
        { type: 'Transactions', id: budgetId },
        { type: 'Payees', id: budgetId },
      ]),
    );
  }, [working, poll, data, query.isFetching, dispatch, budgetId]);
  const send = async (input: Parameters<typeof submit>[0]) => {
    try {
      setMessage('');
      await submit(input).unwrap();
      setDraft(null);
      void query.refetch();
      setPoll(true);
    } catch (err) {
      setMessage(apiErrorMessage(err, t('group.failed')));
    }
  };
  const groups = (data?.groups ?? []).filter((g) => g.name.toLowerCase().includes(search.trim().toLowerCase()));
  const [dismissed, setDismissed] = useState<string[]>([]);
  return (
    <ReviewPage mobile={mobile}>
      <View style={s.row}>
        <Text style={[s.title, mobile ? { width: '100%' } : s.grow]}>{t('screen.title')}</Text>
        <Button label={t('view.transfers')} onPress={() => router.push('/transfers' as never)} />
        <Button
          label={t('group.ask')}
          disabled={poll || mutation.isLoading}
          onPress={() => void send({ action: 'suggest', budget_id: budgetId })}
        />
        <Button active label={t('group.new')} onPress={() => setDraft({ name: '', rules: [exact('')] })} />
      </View>
      {data?.run_id && message === t('group.ready') && (
        <Button
          label={t('undo')}
          disabled={undoState.isLoading}
          onPress={() => {
            if (data.run_id)
              void undo({ budget_id: budgetId, run_id: data.run_id })
                .unwrap()
                .then(
                  (r) => setMessage(t('undo.done', { count: r.restored })),
                  (err) => setMessage(apiErrorMessage(err, t('group.failed'))),
                );
          }}
        />
      )}
      {query.isError ? <Button label={t('transferPayee.retry')} onPress={() => void query.refetch()} /> : null}
      {message || working || query.isLoading ? (
        <Text style={s.note}>{working ? t('group.busy') : query.isLoading ? t('queue.loading') : message}</Text>
      ) : null}
      <View style={mobile ? s.stack : s.columns}>
        {(!mobile || !draft) && (
          <View style={[s.panel, !mobile && s.side]}>
            <Text style={s.heading}>{t('group.groups')}</Text>
            <TextInput
              accessibilityLabel={t('group.search')}
              placeholder={t('group.search')}
              placeholderTextColor={colors.muted}
              value={search}
              onChangeText={setSearch}
              style={s.input}
            />
            {data?.suggestions
              .filter((g) => !dismissed.includes(g.name))
              .map((g, i) => (
                <Button
                  key={i}
                  active
                  label={g.name + ' · ' + t('group.suggest')}
                  onPress={() => setDraft({ ...g, ai: true })}
                />
              ))}
            {groups.slice(0, limit).map((g) => (
              <Pressable
                accessibilityRole="button"
                key={g.id ?? g.name}
                onPress={() => setDraft({ name: g.name, rules: [exact(g.name)] })}
                style={[s.item, draft?.name === g.name && s.selected]}
              >
                <PayeeDot name={g.name} />
                <Text style={[s.bold, s.grow]}>{g.name}</Text>
                <Text style={s.note}>{g.count}</Text>
              </Pressable>
            ))}
            {groups.length > limit ? <Button label={t('group.more')} onPress={() => setLimit(limit + 60)} /> : null}
            {!query.isLoading && !groups.length ? <Text style={s.note}>{t('group.empty')}</Text> : null}
          </View>
        )}
        {draft && data ? (
          <View style={[s.panel, !mobile && s.grow]}>
            <Button label={t('group.back')} onPress={() => setDraft(null)} />
            <Editor
              key={JSON.stringify(draft)}
              initial={draft}
              budgetId={budgetId}
              categories={data.categories}
              busy={mutation.isLoading || poll}
              dismiss={() => {
                setDismissed([...dismissed, draft.name]);
                setDraft(null);
              }}
              suggest={(selection) => void send({ action: 'suggest', budget_id: budgetId, selection })}
              apply={(args) => void send({ action: 'apply', budget_id: budgetId, draft: args })}
            />
          </View>
        ) : !mobile ? (
          <Text style={s.note}>{t('group.select')}</Text>
        ) : null}
      </View>
    </ReviewPage>
  );
}

function Editor({
  initial,
  budgetId,
  categories,
  busy,
  dismiss,
  suggest,
  apply,
}: {
  initial: Draft;
  budgetId: string;
  categories: Queue['categories'];
  busy: boolean;
  dismiss: () => void;
  suggest: (selection: GroupDraft) => void;
  apply: (value: GroupDraft & { revision: string; category_id: string }) => void;
}) {
  const [name, setName] = useState(initial.name);
  const [rules, setRules] = useState(initial.rules);
  const [source, setSource] = useState<Preview['rows'][number] | null>(null);
  const [other, setOther] = useState('');
  const { data: queue } = usePayeeGroupsQuery({ budgetId });
  const [include, setInclude] = useState(false);
  const [category, setCategory] = useState('');
  const [grouped, setGrouped] = useState(true);
  const [request] = usePreviewGroupMutation();
  const [preview, setPreview] = useState<{ key: string; result?: Preview; error?: string }>();
  const draft = useMemo(
    () => groupDraft.safeParse({ name, rules, budget_id: budgetId, include_categorized: include }),
    [name, rules, budgetId, include],
  );
  const key = JSON.stringify(draft.data);
  useEffect(() => {
    if (!draft.success) return;
    let live = true;
    const timer = setTimeout(() => {
      void request(draft.data)
        .unwrap()
        .then(
          (result) => {
            if (live) setPreview({ key, result });
          },
          (err) => {
            if (live) setPreview({ key, error: apiErrorMessage(err, t('group.failed')) });
          },
        );
    }, 350);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [draft, key, request]);
  const view = preview?.key === key ? preview?.result : undefined;
  const selected =
    category || (view?.defaults.length === 1 ? view.defaults[0] : view?.defaults.length ? null : initial.category_id);
  const label = categories.find((c) => c.id === selected)?.label;
  const update = (i: number, fields: Partial<Rule>) =>
    setRules(rules.map((r, j) => (i === j ? { ...r, ...fields } : r)));
  function add(condition: string) {
    if (rules.some((r) => condition && r.condition === condition && r.match_type === 'is')) return;
    setRules([...rules, exact(condition)]);
  }
  return (
    <>
      <Text style={s.heading}>{t('group.merge')}</Text>
      {initial.ai && <Text style={s.note}>{t('group.suggest')}</Text>}
      <Text style={s.bold}>{t('group.keep')}</Text>
      <TextInput style={s.input} value={name} onChangeText={setName} accessibilityLabel={t('group.keep')} />
      <View style={s.row}>
        <Text style={[s.grow, s.bold]}>{t('group.category')}</Text>
        <Button
          label={t('group.askCategory')}
          disabled={busy || !view?.rows.length}
          onPress={() => {
            if (draft.success) suggest(draft.data);
          }}
        />
      </View>
      {view && view.defaults.length > 1 && !category ? <Text style={s.warn}>{t('group.conflict')}</Text> : null}
      <CategoryPicker budgetId={budgetId} onPick={(c) => setCategory(c.id)} placeholder={label} />
      <Text style={s.bold}>{t('group.pattern')}</Text>
      {rules.map((r, i) => (
        <View key={i} style={s.stack}>
          <View style={s.row}>
            <Button
              label={t(
                (
                  {
                    is: 'group.is',
                    contains: 'group.contains',
                    metadata: 'group.metadata',
                    starts_with: 'group.startsWith',
                    ends_with: 'group.endsWith',
                  } as const
                )[r.match_type],
              )}
              onPress={() =>
                update(i, {
                  match_type:
                    payeeRuleMatchTypes[(payeeRuleMatchTypes.indexOf(r.match_type) + 1) % payeeRuleMatchTypes.length],
                })
              }
            />
            <TextInput
              style={[s.input, s.grow]}
              autoCapitalize="none"
              accessibilityLabel={t('group.condition')}
              value={r.condition}
              onChangeText={(condition) => update(i, { condition })}
            />
            <View style={s.row}>
              <Text style={s.note}>{t('group.weight')}</Text>
              <TextInput
                style={[s.input, { width: 64 }]}
                keyboardType="numeric"
                accessibilityLabel={t('group.weight')}
                value={String(r.weight ?? 0)}
                onChangeText={(v) => update(i, { weight: Number(v) || 0 })}
              />
            </View>
            <Button label={t('group.remove')} onPress={() => setRules(rules.filter((_, j) => j !== i))} />
          </View>
        </View>
      ))}
      <Button label={t('group.add')} onPress={() => add('')} />
      <TextInput
        style={s.input}
        placeholderTextColor={colors.muted}
        value={other}
        placeholder={t('group.additional')}
        onChangeText={setOther}
      />
      {!!other &&
        queue?.groups
          .filter((g) => g.name.toLowerCase().includes(other.toLowerCase()))
          .slice(0, 10)
          .map((g) => (
            <Button
              key={g.id ?? g.name}
              label={g.name}
              onPress={() => {
                add(g.name);
                setOther('');
              }}
            />
          ))}
      {source && (
        <RuleFromRow
          source={source}
          close={() => setSource(null)}
          save={(rule, append) => {
            const next = append
              ? rules.filter((r) => r.condition !== rule.condition || r.match_type !== rule.match_type)
              : [];
            setRules([...next, rule]);
            setSource(null);
          }}
        />
      )}
      <View style={s.item}>
        <Text style={[s.bold, s.grow]}>{t('group.include')}</Text>
        <Switch accessibilityLabel={t('group.include')} value={include} onValueChange={setInclude} />
      </View>
      <Text style={s.heading}>{t('group.preview')}</Text>
      <View style={s.row}>
        <Button active={grouped} label={t('group.payee')} onPress={() => setGrouped(true)} />
        <Button active={!grouped} label={t('group.transactions')} onPress={() => setGrouped(false)} />
      </View>
      {view ? (
        <Payments preview={view} grouped={grouped} add={setSource} label={label} />
      ) : (
        <Text style={s.note}>
          {!draft.success ? t('group.invalid') : preview?.key === key ? preview.error : t('group.loading')}
        </Text>
      )}
      <View style={s.row}>
        <Button label={t('group.separate')} onPress={dismiss} />
        <Button
          active
          disabled={busy || !view?.rows.length || !selected || !label}
          label={t('group.apply')}
          onPress={() => {
            if (draft.success && view && selected)
              apply({ ...draft.data, revision: view.revision, category_id: selected });
          }}
        />
      </View>
    </>
  );
}

function Payments({
  preview,
  grouped,
  add,
  label,
}: {
  preview: Preview;
  grouped: boolean;
  add: (value: Preview['rows'][number]) => void;
  label?: string;
}) {
  const { formatMoney, formatDate } = useMoneyFormat();
  const [open, setOpen] = useState('');
  const [limit, setLimit] = useState(40);
  const money = (n: number) => formatMoney(milliToCents(Math.abs(n)));
  const total = (rows: Preview['rows']) => money(rows.reduce((a, b) => a + b.amount, 0));
  const groups = new Map<string, Preview['rows']>();
  for (const r of preview.rows) {
    const name = grouped ? r.payee : r.id;
    const list = groups.get(name);
    if (list) list.push(r);
    else groups.set(name, [r]);
  }
  const previous = preview.rows.filter((r) => r.category);
  return (
    <>
      {preview.excluded > 0 && (
        <Text style={s.note}>
          {t('group.excluded')} · {preview.excluded}
        </Text>
      )}
      {[...groups].slice(0, limit).map(([name, rows]) => (
        <View key={name} style={s.stack}>
          {grouped && (
            <Pressable style={s.item} accessibilityRole="button" onPress={() => setOpen(open === name ? '' : name)}>
              <Text style={[s.bold, s.grow]}>
                {open === name ? '⌄' : '›'} {name} · {rows.length}
              </Text>
              <Text style={s.bold}>{total(rows)}</Text>
            </Pressable>
          )}
          {grouped && open === name && (
            <Button label={t('group.rule')} onPress={() => add({ ...rows[0], text: name, metadata: null })} />
          )}
          {(!grouped || open === name) &&
            rows.slice(0, limit).map((r) => (
              <View key={r.id} style={s.row}>
                <Text style={[s.note, s.grow]}>
                  {formatDate(r.date)} · {r.account} · {r.text}
                </Text>
                <Text style={s.bold}>{money(r.amount)}</Text>
                <Button label={t('group.rule')} onPress={() => add(r)} />
              </View>
            ))}
        </View>
      ))}
      {(groups.size > limit || (groups.get(open)?.length ?? 0) > limit) && (
        <Button label={t('group.more')} onPress={() => setLimit(limit + 40)} />
      )}
      {previous.length > 0 && (
        <View style={s.stack}>
          <Text style={s.warn}>
            {t('group.changed')} · {previous.length}
          </Text>
          {[...new Set(previous.map((r) => r.category))].map((c) => (
            <Text key={c} style={s.warn}>
              {c} → {label || t('group.category')}
            </Text>
          ))}
        </View>
      )}
      <Text style={s.bold}>
        {preview.rows.length
          ? preview.rows.length + ' ' + t('group.payments') + ' · ' + total(preview.rows)
          : t('group.empty')}
      </Text>
    </>
  );
}
function RuleFromRow({
  source,
  close,
  save,
}: {
  source: Preview['rows'][number];
  close: () => void;
  save: (rule: Rule, append: boolean) => void;
}) {
  const [append, setAppend] = useState(true);
  const [rule, setRule] = useState(exact(source.text));
  const entries = metadataEntries(source.metadata as Record<string, unknown> | null);
  return (
    <Modal visible transparent onRequestClose={close}>
      <View style={s.overlay}>
        <View style={[s.panel, { width: '100%', maxWidth: 560, maxHeight: '90%' }]}>
          <Text style={s.heading}>{t('group.rule')}</Text>
          <Text style={s.note}>
            {source.text} · {source.account}
          </Text>
          <View style={s.row}>
            <Button label={t('group.newRule')} active={!append} onPress={() => setAppend(false)} />
            <Button label={t('group.append')} active={append} onPress={() => setAppend(true)} />
          </View>
          <Button label={t('group.byText')} onPress={() => setRule(exact(source.text))} />
          <TextInput
            style={s.input}
            value={rule.condition}
            onChangeText={(condition) => setRule({ ...rule, condition })}
          />
          <ScrollView>
            {entries.map((e, i) => (
              <Pressable
                style={s.btn}
                key={i}
                onPress={() =>
                  setRule({
                    match_type: 'metadata',
                    condition: '.' + e.path + ' == ' + JSON.stringify(e.value),
                    weight: 0,
                  })
                }
              >
                <Text style={s.note}>{e.path}</Text>
                <Text style={s.bold}>{e.value}</Text>
              </Pressable>
            ))}
          </ScrollView>
          <View style={s.row}>
            <Button label={t('transferPayee.metadataClose')} onPress={close} />
            <Button active label={t('group.toDraft')} onPress={() => save(rule, append)} />
          </View>
        </View>
      </View>
    </Modal>
  );
}
const s = StyleSheet.create({
  overlay: { flex: 1, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.bg, padding: 15 },
  page: { backgroundColor: colors.bg, flex: 1 },
  body: { padding: 16, gap: 14, paddingBottom: 90 },
  columns: { flexDirection: 'row', alignItems: 'flex-start', gap: 16 },
  side: { width: '30%' },
  panel: {
    borderWidth: 1,
    borderColor: colors.border2,
    borderRadius: 12,
    backgroundColor: colors.card,
    gap: 12,
    padding: 14,
  },
  stack: { gap: 8 },
  row: { flexDirection: 'row', gap: 8, alignItems: 'center', flexWrap: 'wrap' },
  item: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: colors.card2,
    padding: 12,
    gap: 10,
    borderRadius: 9,
    borderWidth: 1,
    borderColor: colors.border2,
  },
  selected: { backgroundColor: colors.indigoSoft, borderColor: colors.indigo2 },
  grow: { flex: 1, minWidth: 100 },
  btn: {
    paddingVertical: 11,
    paddingHorizontal: 12,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: colors.border2,
    backgroundColor: colors.card2,
  },
  input: {
    color: colors.text,
    padding: 10,
    borderRadius: 7,
    borderWidth: 1,
    borderColor: colors.border2,
    backgroundColor: colors.bg,
  },
  active: { backgroundColor: colors.indigo },
  dim: { opacity: 0.5 },
  title: { color: colors.text, fontSize: 24, fontWeight: '800' },
  heading: { color: colors.text, fontWeight: '700', fontSize: 19 },
  bold: { color: colors.text, fontWeight: '600' },
  note: { color: colors.muted },
  warn: { color: colors.yellowPillFg },
});
