import { useEffect, useState } from 'react';
import { View, Text, TextInput, Switch, Pressable, ScrollView } from 'react-native';
import type { GroupDraft, GroupApply, MergeItem } from '@shared/contracts/categorize';
import { usePayeeGroupsQuery, useAddCategoryMutation } from '@/budget/data/api';
import { milliToCents } from '@/budget/data/mapping';
import { useBudgetModel } from '@/state/useBudgetModel';
import { useMoneyFormat } from '@/ui/moneyFormat';
import { colors as c } from '@/ui/theme';
import { Action, BankMark, Choice, Glyph, Merchant, Segments, Sheet, r } from '@/ui/ReviewControls';
import { t } from './i18n';
import { useReviewPreview } from './useReviewPreview';
import { appendRule, exact, impact, type Draft, type Payment, type Rule } from './review.logic';
import { RuleFields, RuleSheet } from './RuleSheet';
import { ConfidencePercent } from './CategorizeBits';
import { apiErrorMessage } from '@/platform/api/baseQuery';

function Categories({ budgetId, close, pick }: { budgetId: string; close: () => void; pick: (id: string) => void }) {
  const { data, refetch } = usePayeeGroupsQuery({ budgetId });
  const { budget } = useBudgetModel();
  const groups = budget?.groups.filter((g) => !g.internal && !g.isCreditCardPayments) ?? [];
  const [search, filter] = useState(''),
    [create, toggle] = useState(false),
    [group, change] = useState(groups[0]?.id ?? '');
  const [add, status] = useAddCategoryMutation();
  const [error, report] = useState('');
  return (
    <Sheet title={create ? t('review.create') : t('group.category')} close={close}>
      <TextInput
        style={r.input}
        placeholderTextColor={c.muted}
        placeholder={t('group.category')}
        value={search}
        onChangeText={filter}
      />
      {create ? (
        <>
          <Choice label={t('review.history')} value={group} options={groups.map((g) => [g.id, g.name])} pick={change} />
          {error && <Text style={{ color: c.redFg }}>{error}</Text>}
          <Action
            active
            label={t('review.save')}
            disabled={!group || !search.trim() || status.isLoading}
            onPress={() =>
              void add({
                budgetId,
                groupId: group,
                name: search.trim(),
                sortOrder: groups.find((g) => g.id === group)?.categoryIds.length ?? 0,
              })
                .unwrap()
                .then(
                  (result) => {
                    void refetch();
                    pick(result.id);
                  },
                  (e) => report(apiErrorMessage(e, t('group.failed'))),
                )
            }
          />
        </>
      ) : (
        <>
          <Action accent icon="plus" label={t('review.create')} onPress={() => toggle(true)} />
          {data?.categories
            .filter((x) => x.label.toLowerCase().includes(search.toLowerCase()))
            .map((x) => (
              <Pressable key={x.id} style={[r.item, r.inline]} onPress={() => pick(x.id)}>
                <Merchant name={x.label} size={19} />
                <Text style={[r.bold, r.flex]}>{x.label}</Text>
              </Pressable>
            ))}
        </>
      )}
    </Sheet>
  );
}
export function Editor({
  initial,
  budgetId,
  mobile,
  busy,
  threshold,
  remember,
  split,
  dismiss,
  apply,
  merge,
  suggest,
}: {
  initial: Draft;
  budgetId: string;
  mobile: boolean;
  busy: boolean;
  threshold: number;
  remember: (draft: Draft) => void;
  split: (draft: Draft) => void;
  dismiss: () => void;
  merge: (item: MergeItem) => void;
  apply: (draft: GroupApply) => void;
  suggest: (selection: GroupDraft) => void;
}) {
  const { name, rules, origin } = initial;
  const { data } = usePayeeGroupsQuery({ budgetId });
  const [include, setInclude] = useState(false),
    [mode, change] = useState<'group' | 'list'>('group');
  const [pickCategory, picker] = useState(false),
    [editing, edit] = useState(!name || !!origin);
  const [source, inspect] = useState<Payment[] | null>(null),
    [other, search] = useState('');
  const { view, draft, error } = useReviewPreview(budgetId, name, rules, include);
  // A classified payment can provide evidence without opting in to overwrite its category.
  const evidence = useReviewPreview(budgetId, name, initial.entryIds ? rules : [], true);
  useEffect(() => {
    if (!initial.entryIds || !evidence.view) return;
    const ids = new Set(initial.entryIds);
    const selectedRows = evidence.view.rows.filter((row) => ids.has(row.id));
    if (selectedRows.length) inspect(selectedRows);
    remember({ ...initial, entryIds: undefined });
  }, [initial, evidence.view, remember]);
  const { formatMoney, formatDateShort } = useMoneyFormat();
  const selected =
    initial.chosen ||
    (view?.defaults.length === 1
      ? view.defaults[0]
      : view?.defaults.length
        ? null
        : (initial.category_confidence ?? 1) >= threshold
          ? initial.category_id
          : null);
  const label = data?.categories.find((x) => x.id === selected)?.label;
  const rows = view?.rows ?? [];
  useEffect(() => {
    if (include || !view || initial.entryIds || initial.ai || (!origin && !initial.summary && initial.members)) return;
    const counts = new Map<string, number>();
    for (const row of view.rows) counts.set(row.payee, (counts.get(row.payee) ?? 0) + 1);
    const summary = {
      count: view.rows.length,
      amount: view.rows.reduce((sum, row) => sum + row.amount, 0),
      members: [...counts.keys()],
      memberCounts: Object.fromEntries(counts),
    };
    if (JSON.stringify(summary) !== JSON.stringify(initial.summary)) remember({ ...initial, summary });
  }, [view, initial, origin, remember, include]);
  const { fresh, same, changes } = impact(rows, selected ?? undefined);
  const amount = (rows: Payment[]) => formatMoney(milliToCents(Math.abs(rows.reduce((n, x) => n + x.amount, 0))));
  const modify = (next: Rule[]) =>
    remember({
      ...initial,
      rules: next,
      category_id: null,
      category_confidence: undefined,
      members: undefined,
      summary: undefined,
      ai: false,
      source: 'user',
      confidence: undefined,
    });
  const save = (d: Draft) => {
    if (d.name === name) modify(d.rules);
    else split(d);
    inspect(null);
  };
  const matches = new Set(rows.map((row) => row.id));
  const stayed = origin?.ids.filter((id) => !matches.has(id)).length ?? 0;
  const stayPercent = origin ? Math.round((100 * stayed) / origin.ids.length) : 0;
  const moved = (origin?.ids.length ?? 0) - stayed;
  const splitFrom = (list: Payment[]) =>
    split({
      name: list.length < rows.length ? list[0].payee : '',
      origin: { name, ids: rows.map((x) => x.id) },
      rules: [
        {
          ...exact(list[0].text),
          ...(list.every((x) => x.text === list[0].text) ? {} : { condition: '', match_type: 'contains' as const }),
          weight: Math.max(...rules.map((x) => x.weight ?? 0)) + 10,
        },
      ],
    });
  return (
    <View style={[r.flex, r.pane, mobile ? { gap: 6 } : [r.panel, { padding: 0, gap: 0 }]]}>
      <ScrollView
        testID="payee-group-review"
        style={r.paneScroll}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ gap: mobile ? 12 : 16, padding: mobile ? 1 : 19, paddingBottom: 20 }}
      >
        <View style={r.wrap}>
          {!mobile && (
            <Text style={[r.heading, r.flex]}>
              {origin ? t('review.split') + ' · ' + origin.name : t('group.merge')}
            </Text>
          )}
          {initial.ai && (
            <View style={[r.inline, r.accent, { borderWidth: 1, borderRadius: 7, padding: 7 }]}>
              <Glyph name="creation" color={c.violetLight} />
              <Text style={{ color: c.violetLight, fontWeight: '700' }}>{t('group.suggest')}</Text>
            </View>
          )}
          {initial.confidence != null && <ConfidencePercent confidence={initial.confidence} />}
        </View>
        <View style={mobile ? r.stack : r.inline}>
          <View style={mobile ? r.inline : [r.inline, r.flex]}>
            <Text style={r.bold}>{origin ? t('review.newPayee') : t('group.keep')}</Text>
            <TextInput
              accessibilityLabel={origin ? t('review.newPayee') : t('group.keep')}
              style={[r.input, r.flex]}
              value={name}
              placeholderTextColor={c.muted}
              placeholder={t('review.payee')}
              onChangeText={(value) =>
                remember({
                  ...initial,
                  name: value,
                  source: 'user',
                  ai: false,
                  confidence: undefined,
                  category_id: null,
                  category_confidence: undefined,
                })
              }
            />
          </View>
          <View style={mobile ? r.inline : [r.inline, { flex: 1.25 }]}>
            <Text style={r.bold}>{t('group.category')}</Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t('group.category')}
              style={[r.inline, r.field, r.flex]}
              onPress={() => picker(true)}
            >
              <Merchant name={label || name} size={20} />
              <Text numberOfLines={1} style={[r.flex, r.bold]}>
                {label?.split(' / ').pop() ?? t('row.chooseCategory')}
              </Text>
              {initial.category_confidence != null && !initial.chosen && selected === initial.category_id && (
                <ConfidencePercent confidence={initial.category_confidence} />
              )}
              <Glyph name="chevron-down" size={18} />
            </Pressable>
            <Action
              icon="creation"
              iconOnly
              accent
              label={t('group.askCategory')}
              disabled={busy || !rows.length}
              onPress={() => {
                if (draft) suggest(draft);
              }}
            />
          </View>
        </View>
        {view && view.defaults.length > 1 && !initial.chosen && (
          <Text style={{ color: c.yellow }}>{t('group.conflict')}</Text>
        )}
        <View style={r.wrap}>
          <Action
            small
            icon={editing ? 'chevron-up' : 'tune-variant'}
            accent={editing}
            label={t('review.rules') + ' · ' + rules.length}
            onPress={() => edit(!editing)}
          />
          {!origin && (
            <Action
              small
              icon="call-split"
              label={t('review.split')}
              disabled={!rows.length}
              onPress={() => splitFrom(rows)}
            />
          )}

          {initial.ai && <Action small label={t('group.separate')} onPress={dismiss} />}
          {!initial.ai && initial.source === 'user' && initial.members?.length !== 1 && (
            <Action small label={t('review.discard')} onPress={dismiss} />
          )}
        </View>
        {editing && (
          <View style={r.item}>
            <Text style={r.sub}>{t('group.pattern')}</Text>
            {rules.map((rule, i) => (
              <View style={r.inline} key={i}>
                <View style={r.flex}>
                  <RuleFields rule={rule} update={(x) => modify(rules.map((v, j) => (i === j ? x : v)))} />
                </View>
                <Action
                  icon="trash-can-outline"
                  iconOnly
                  label={t('group.remove')}
                  onPress={() => modify(rules.filter((_, j) => j !== i))}
                />
              </View>
            ))}
            <View style={r.wrap}>
              <Action icon="plus" label={t('group.add')} onPress={() => modify([...rules, exact('')])} />
              <TextInput
                style={[r.input, r.flex, { minWidth: 140 }]}
                placeholderTextColor={c.muted}
                placeholder={t('group.additional')}
                value={other}
                onChangeText={search}
              />
            </View>
            {!!other &&
              data?.groups
                .filter((g) => g.name.toLowerCase().includes(other.toLowerCase()))
                .slice(0, 8)
                .map((g) => (
                  <Action
                    key={g.id ?? g.name}
                    icon="plus"
                    label={g.name}
                    onPress={() => {
                      modify(appendRule(rules, exact(g.name)));
                      search('');
                    }}
                  />
                ))}
          </View>
        )}
        <View style={[r.item, r.inline, { paddingVertical: 7 }, include && r.selected]}>
          <Text style={[r.bold, r.flex]}>{t('group.include')}</Text>
          <Switch
            accessibilityLabel={t('group.include')}
            value={include}
            trackColor={{ true: c.violet, false: c.reviewLine }}
            thumbColor={c.white}
            onValueChange={setInclude}
          />
        </View>
        <Text style={r.heading}>{origin ? t('review.splitPreview') : t('group.preview')}</Text>
        {origin && view && (
          <View style={r.item}>
            <View style={{ height: 24, borderRadius: 6, overflow: 'hidden', flexDirection: 'row' }}>
              {[stayPercent, 100 - stayPercent].map((percent, i) => (
                <View
                  key={i}
                  style={[r.center, { width: (percent + '%') as `${number}%`, backgroundColor: i ? c.mint : c.violet }]}
                >
                  {percent >= 14 && <Text style={[r.bold, i === 1 && { color: c.bg }]}>{percent}%</Text>}
                </View>
              ))}
            </View>
            <View style={r.inline}>
              <Merchant name={origin.name} />
              <Text style={[r.bold, r.flex]}>{origin.name}</Text>
              <Text style={r.bold}>
                {stayed} {t('review.stay')}
              </Text>
            </View>
            <View style={[r.inline, r.line, { paddingTop: 7 }]}>
              <Merchant name={name} />
              <Text style={[r.bold, r.flex]}>
                {name}
                {label ? ' · ' + label : ''}
              </Text>
              <Text style={[r.bold, { color: c.mint }]}>
                {moved} {t('review.move')}
              </Text>
            </View>
          </View>
        )}
        <View style={!mobile && { width: 340 }}>
          <Segments
            value={mode}
            pick={change}
            choices={[
              ['group', t('group.payee')],
              ['list', t('group.transactions')],
            ]}
          />
        </View>
        {view ? (
          <Payments rows={rows} grouped={mode === 'group'} mobile={mobile} inspect={inspect} split={splitFrom} />
        ) : (
          <Text style={r.note}>{error ?? t('group.loading')}</Text>
        )}
        {view && view.excluded > 0 && (
          <View style={r.inline}>
            <Glyph name="shield-check-outline" color={c.muted} />
            <Text style={r.note}>
              {t('group.excluded')} · {view.excluded}
            </Text>
          </View>
        )}
        {changes.length > 0 && (
          <View style={[r.item, { borderColor: c.yellow, backgroundColor: '#291e12' }]}>
            <View style={r.inline}>
              <Glyph name="alert-circle-outline" color={c.yellow} />
              <Text style={[r.sub, { color: c.yellow }]}>
                {t('group.changed')} · {changes.length}
              </Text>
            </View>
            {changes.map((x) => (
              <View key={x.id}>
                <Text style={r.bold}>
                  {formatDateShort(x.date)} · {x.text} · {amount([x])}
                </Text>
                <Text style={{ color: c.text }}>
                  {x.payee} / {x.category} → {x.payee} / {label?.split(' / ').pop()}
                </Text>
              </View>
            ))}
          </View>
        )}
      </ScrollView>
      <View
        style={[
          r.line,
          {
            gap: 10,
            padding: mobile ? 4 : 16,
            backgroundColor: c.review,
            borderBottomLeftRadius: 13,
            borderBottomRightRadius: 13,
          },
        ]}
      >
        {include && !!view && (
          <Text style={r.note}>
            {fresh} {t('review.new')} · {changes.length} {t('review.changed')} · {same} {t('review.same')}
          </Text>
        )}
        <View style={mobile ? r.stack : r.inline}>
          <View style={[r.inline, !mobile && r.flex]}>
            <Glyph name="check-circle" color={rows.length ? c.mint : c.muted} />
            <Text style={r.sub}>
              {t('group.payments', { count: rows.length })} · {amount(rows)}
            </Text>
          </View>
          <View style={r.inline}>
            <Action
              fill={mobile}
              icon="call-merge"
              accent
              label={origin ? t('review.splitApply') : t('batch.merge')}
              disabled={
                busy ||
                !draft ||
                !view ||
                !rows.length ||
                (view.defaults.length > 1 && !initial.chosen) ||
                (!origin &&
                  rows.every((row) => row.payee === name) &&
                  rules.length === 1 &&
                  rules[0].condition === name &&
                  rules[0].match_type === 'is')
              }
              onPress={() => {
                if (draft && view)
                  merge({
                    ...draft,
                    source: initial.ai ? 'jev' : 'user',
                    resolve_default: view.defaults.length > 1 ? initial.chosen : undefined,
                    members: [...new Set(rows.map((row) => row.payee))],
                    revision: view.revision,
                  });
              }}
            />
            <Action
              fill={mobile}
              icon="tag-outline"
              active
              label={t('group.apply')}
              disabled={busy || !view || !rows.length || !label || !selected}
              onPress={() => {
                if (draft && view && selected)
                  apply({ ...draft, revision: view.revision, category_id: selected, category_only: true });
              }}
            />
          </View>
        </View>
      </View>
      {pickCategory && (
        <Categories
          budgetId={budgetId}
          close={() => picker(false)}
          pick={(id) => {
            remember({ ...initial, chosen: id });
            picker(false);
          }}
        />
      )}
      {source && (
        <RuleSheet
          budgetId={budgetId}
          source={source}
          include={include}
          current={initial}
          close={() => inspect(null)}
          baseCount={rows.length}
          save={save}
        />
      )}
    </View>
  );
}
function Payments({
  rows,
  grouped,
  mobile,
  inspect,
  split,
}: {
  rows: Payment[];
  grouped: boolean;
  mobile: boolean;
  inspect: (list: Payment[]) => void;
  split: (list: Payment[]) => void;
}) {
  const [open, toggle] = useState(''),
    [limit, more] = useState(40);
  const { formatMoney, formatDateShort } = useMoneyFormat();
  const groups = new Map<string, Payment[]>();
  for (const row of rows) {
    const key = grouped ? row.payee : row.id;
    const list = groups.get(key) ?? [];
    list.push(row);
    groups.set(key, list);
  }
  if (!rows.length) return <Text style={r.note}>{t('group.empty')}</Text>;
  return (
    <View style={r.stack}>
      {!grouped && !mobile && (
        <View style={r.inline}>
          {[t('review.date'), t('review.account'), t('review.payee'), t('review.amount')].map((x) => (
            <Text style={[r.eyebrow, r.flex]} key={x}>
              {x}
            </Text>
          ))}
        </View>
      )}
      {[...groups].slice(0, limit).map(([key, list]) => (
        <View key={key} style={[r.item, { paddingVertical: 8 }, open === key && { borderColor: c.violetLine }]}>
          {grouped && (
            <View style={r.wrap}>
              <Pressable
                style={[r.inline, r.flex, { minWidth: 160 }]}
                accessibilityRole="button"
                onPress={() => toggle(open === key ? '' : key)}
              >
                <Glyph name={open === key ? 'chevron-down' : 'chevron-right'} />
                <View style={[r.flex, !mobile && r.inline]}>
                  <View style={!mobile && r.flex}>
                    <Text style={r.sub}>{key}</Text>
                    <Text style={r.note}>{t('group.payments', { count: list.length })}</Text>
                  </View>
                  <Text style={[r.amount, mobile && { fontSize: 14, marginTop: 3 }]}>
                    {formatMoney(milliToCents(Math.abs(list.reduce((n, x) => n + x.amount, 0))))}
                  </Text>
                </View>
              </Pressable>
              <Action
                small
                icon={mobile ? 'filter-plus-outline' : 'plus'}
                iconOnly={mobile}
                accent
                label={t('review.rule')}
                onPress={() => inspect(list)}
              />
              {open === key && (
                <Action
                  small
                  icon="call-split"
                  iconOnly={mobile}
                  label={t('review.split')}
                  onPress={() => split(list)}
                />
              )}
            </View>
          )}
          {(!grouped || open === key) &&
            list.slice(0, limit).map((row) => (
              <Pressable
                key={row.id}
                accessibilityRole="button"
                accessibilityLabel={t('group.rule') + ' ' + row.text}
                onPress={() => inspect([row])}
                style={[r.inline, grouped && r.line, { paddingVertical: 7 }]}
              >
                {!mobile && (
                  <>
                    <Glyph name="calendar-outline" size={16} />
                    <Text style={[r.note, { width: 80 }]}>{formatDateShort(row.date)}</Text>
                  </>
                )}
                <BankMark name={row.account} />
                <View style={r.flex}>
                  <Text style={r.bold}>{mobile ? row.text : row.account}</Text>
                  {mobile && (
                    <Text style={r.note}>
                      {formatDateShort(row.date)} · {row.account}
                    </Text>
                  )}
                </View>
                {!mobile && <Text style={[r.note, r.flex]}>{row.text}</Text>}
                <Text style={r.amount}>{formatMoney(milliToCents(Math.abs(row.amount)))}</Text>
                <Glyph name="dots-horizontal" />
              </Pressable>
            ))}
        </View>
      ))}
      {(groups.size > limit || (groups.get(open)?.length ?? 0) > limit) && (
        <Action label={t('group.more')} onPress={() => more(limit + 40)} />
      )}
    </View>
  );
}
