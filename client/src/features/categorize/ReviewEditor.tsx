import { useEffect, useState } from 'react';
import { View, Text, TextInput, Switch, Pressable, ScrollView } from 'react-native';
import type { GroupDraft, GroupApply, MergeItem } from '@shared/contracts/categorize';
import { useGetPayeesWithTransfersQuery, usePayeeGroupsQuery } from '@/budget/data/api';
import { milliToCents } from '@/budget/data/mapping';
import { useMoneyFormat } from '@/ui/moneyFormat';
import { colors as c } from '@/ui/theme';
import { Action, BankMark, Glyph, Merchant, Segments, r } from '@/ui/ReviewControls';
import { t } from './i18n';
import { useReviewPreview } from './useReviewPreview';
import { appendRule, exact, impact, isCreated, isMerge, isSinglePayee, reviewCategory, type Draft, type Payment, type Rule } from './review.logic';
import { RuleList } from './RuleList';
import { RuleFields, RuleSheet } from './RuleSheet';
import { ConfidencePercent } from './CategorizeBits';
import { CategorySheet } from './CategorySheet';
import { joinedPayee, savedPayees } from './create.logic';

export function Editor({
  initial,
  budgetId,
  mobile,
  busy,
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
  remember: (draft: Draft) => void;
  split: (draft: Draft) => void;
  dismiss: () => void;
  merge: (item: MergeItem) => void;
  apply: (draft: GroupApply) => void;
  suggest: (selection: GroupDraft) => void;
}) {
  const { name, rules, origin } = initial;
  const single = isSinglePayee(initial);
  const [paneWidth, setPaneWidth] = useState(0);
  const compact = mobile || paneWidth < 640;
  const hideActionIcons = paneWidth < 360;
  const { data } = usePayeeGroupsQuery({ budgetId });
  const [include, setInclude] = useState(false),
    [mode, change] = useState<'group' | 'list'>('group');
  const [pickCategory, picker] = useState(false),
    [editing, edit] = useState(!name || !!origin);
  const [source, inspect] = useState<Payment[] | null>(null),
    [other, search] = useState('');
  const category = useReviewPreview(budgetId, name, rules, include, initial.payee_names);
  // Creating uses the whole raw identity. Categorization is independently
  // guarded by the revision of the rows the person opted to categorize.
  const showHistory = !single && !!initial.members && initial.hasHistory && !include;
  const evidence = useReviewPreview(
    budgetId,
    name,
    initial.entryIds || showHistory ? rules : [],
    true,
    initial.payee_names,
  );
  const { view, draft, error } = showHistory ? evidence : category;
  const payeeRows = view?.rows ?? [];
  // Rules the payee already has stored. The server keeps them, so they are shown but not edited here.
  const saved = (initial.aliases ?? []).map(exact).filter((rule) => appendRule(rules, rule) !== rules);
  const created = isCreated(initial, data?.groups ?? []);
  // Jev proposed the name of a saved payee. A name typed by hand has to be free instead.
  const { data: allPayees } = useGetPayeesWithTransfersQuery({ budgetId });
  const joins = initial.ai && joinedPayee(initial, initial.members ?? [], savedPayees(allPayees))?.name === name;
  const rows = category.view?.rows ?? [];
  useEffect(() => {
    if (!initial.entryIds || !evidence.view) return;
    const ids = new Set(initial.entryIds);
    const selectedRows = evidence.view.rows.filter((row) => ids.has(row.id));
    if (selectedRows.length) inspect(selectedRows);
    remember({ ...initial, entryIds: undefined, hasHistory: selectedRows.some((row) => !!row.category_id) });
  }, [initial, evidence.view, remember]);
  const { formatMoney, formatDateShort } = useMoneyFormat();
  const selected = reviewCategory(initial, view?.defaults ?? [], new Set(data?.categories.map((c) => c.id)));
  const label = data?.categories.find((x) => x.id === selected)?.label;
  useEffect(() => {
    if (include || !view || initial.entryIds || initial.ai || (!origin && !initial.summary && initial.members)) return;
    const counts = new Map<string, number>();
    for (const row of view.rows) counts.set(row.payee, (counts.get(row.payee) ?? 0) + 1);
    const summary = {
      count: view.rows.length,
      pending: view.rows.filter((r) => !r.category_id).length,
      amount: view.rows.reduce((sum, row) => sum + row.amount, 0),
      members: [...counts.keys()],
      memberCounts: Object.fromEntries(counts),
    };
    if (JSON.stringify(summary) !== JSON.stringify(initial.summary)) remember({ ...initial, summary });
  }, [view, initial, origin, remember, include]);
  const { fresh, same, changes } = impact(rows, selected);
  const amount = (rows: Payment[]) => formatMoney(milliToCents(Math.abs(rows.reduce((n, x) => n + x.amount, 0))));
  const modify = (next: Rule[]) =>
    remember({
      ...initial,
      rules: next,
      category_id: null,
      category_confidence: undefined,
      members: undefined,
      payee_names: undefined,
      summary: undefined,
      ai: false,
      source: 'user',
      confidence: undefined,
    });
  const save = (d: Draft) => {
    if (d.name === name) modify(d.rules);
    else split({ ...d, hasHistory: include || initial.hasHistory });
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
      hasHistory: initial.hasHistory,
      rules: [
        {
          ...exact(list[0].text),
          ...(list.every((x) => x.text === list[0].text) ? {} : { condition: '', match_type: 'contains' as const }),
          weight: Math.max(...rules.map((x) => x.weight ?? 0)) + 10,
        },
      ],
    });
  return (
    <View
      onLayout={(event) => setPaneWidth(event.nativeEvent.layout.width)}
      style={[r.flex, r.pane, mobile ? { gap: 6 } : [r.panel, { padding: 0, gap: 0 }]]}
    >
      <ScrollView
        testID="payee-group-review"
        style={r.paneScroll}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ gap: mobile ? 12 : 16, padding: mobile ? 1 : 19, paddingBottom: 20 }}
      >
        <View style={compact && !mobile ? r.stack : r.wrap}>
          {!mobile && (
            <Text style={[r.heading, !compact && r.flex]}>
              {origin ? t('review.split') + ' · ' + origin.name : t(isMerge(initial) ? 'group.merge' : 'review.payee')}
            </Text>
          )}
          {(initial.ai || initial.confidence != null) && (
            <View style={r.inline}>
              {initial.ai && (
                <View style={[r.inline, r.accent, { borderWidth: 1, borderRadius: 7, padding: 7 }]}>
                  <Glyph name="creation" color={c.violetLight} />
                  <Text style={{ color: c.violetLight, fontWeight: '700' }}>{t('group.suggest')}</Text>
                </View>
              )}
              {initial.confidence != null && <ConfidencePercent confidence={initial.confidence} />}
            </View>
          )}
        </View>
        <View style={compact ? r.stack : r.inline}>
          <View style={compact ? r.inline : [r.inline, r.flex]}>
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
          <View style={compact ? r.inline : [r.inline, { flex: 1.25 }]}>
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
              disabled={busy || !rows.length || !category.view}
              onPress={() => {
                if (category.draft) suggest(category.draft);
              }}
            />
          </View>
        </View>
        {joins && <Text style={{ color: c.mint }}>{t('batch.joins', { name })}</Text>}
        {view && view.defaults.length > 1 && !initial.chosen && (
          <Text style={{ color: c.yellow }}>{t('group.conflict')}</Text>
        )}
        <View style={r.wrap}>
          <Action
            small
            icon={editing ? 'chevron-up' : 'tune-variant'}
            accent={editing}
            label={t('review.rules') + ' · ' + (rules.length + saved.length)}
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
        {!editing && (
          <View style={[r.item, { paddingVertical: 4 }]}>
            <RuleList rules={[...rules, ...saved]} />
          </View>
        )}
        {editing && (
          <View style={r.item}>
            <Text style={r.sub}>{t('group.pattern')}</Text>
            {rules.map((rule, i) => (
              <View style={r.inline} key={i}>
                <View style={r.flex}>
                  <RuleFields budgetId={budgetId} rule={rule} update={(x) => modify(rules.map((v, j) => (i === j ? x : v)))} />
                </View>
                <Action
                  icon="trash-can-outline"
                  iconOnly
                  label={t('group.remove')}
                  onPress={() => modify(rules.filter((_, j) => j !== i))}
                />
              </View>
            ))}
            {!!saved.length && (
              <>
                <Text style={r.sub}>{t('group.savedRules')}</Text>
                <RuleList rules={saved} />
              </>
            )}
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
          <View style={r.flex}>
            <Text style={r.bold}>{t('group.include')}</Text>
            {!!category.view?.excluded && (
              <Text style={r.note}>
                {t('group.pending', { count: rows.length })} ·{' '}
                {t('group.protected', { count: category.view.excluded })}
              </Text>
            )}
          </View>
          <Switch
            accessibilityLabel={t('group.include')}
            value={include}
            trackColor={{ true: c.violet, false: c.reviewLine }}
            thumbColor={c.white}
            onValueChange={setInclude}
          />
        </View>
        <Text style={r.heading}>
          {t(origin ? 'review.splitPreview' : isMerge(initial) ? 'group.preview' : 'review.matches')}
        </Text>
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
        <View style={!compact && { width: 340 }}>
          <Segments
            value={mode}
            pick={change}
            choices={[
              ['group', t('group.payee')],
              ['list', t('group.transactions')],
            ]}
          />
        </View>
        {category.view ? (
          <Payments rows={rows} grouped={mode === 'group'} mobile={compact} inspect={inspect} split={splitFrom} />
        ) : (
          <Text style={r.note}>{category.error ?? error ?? t('group.loading')}</Text>
        )}
        {showHistory && category.view && error && <Text style={r.note}>{error}</Text>}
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
        {!created && label && rows.length > 0 && (
          <Text style={r.note}>
            {t('group.alsoCategorizes', { count: rows.length, category: label.split(' / ').pop() ?? label })}
          </Text>
        )}
        <View style={compact ? r.stack : r.inline}>
          <View style={[r.inline, !compact && r.flex]}>
            <Glyph name="check-circle" color={rows.length ? c.mint : c.muted} />
            <Text style={r.sub}>
              {t('group.payments', { count: rows.length })} · {amount(rows)}
            </Text>
          </View>
          <View style={r.inline}>
            {created ? (
              <Action
                fill={compact}
                icon={hideActionIcons ? undefined : 'tag-outline'}
                active
                label={t('group.apply')}
                disabled={busy || !view || !rows.length || !label || !selected}
                onPress={() => {
                  if (category.draft && category.view && selected)
                    apply({
                      ...category.draft,
                      revision: category.view.revision,
                      category_id: selected,
                      category_only: true,
                    });
                }}
              />
            ) : (
              <Action
                fill={compact}
                icon={hideActionIcons ? undefined : origin ? 'call-split' : 'plus'}
                active
                label={
                  t(origin ? 'review.splitApply' : 'batch.create') +
                  (payeeRows.length > rows.length ? ' · ' + t('group.payments', { count: payeeRows.length }) : '')
                }
                disabled={
                  busy ||
                  !draft ||
                  !view ||
                  !category.view ||
                  !payeeRows.length ||
                  (view.defaults.length > 1 && !initial.chosen)
                }
                onPress={() => {
                  if (draft && view)
                    merge({
                      ...draft,
                      source: initial.ai ? 'jev' : 'user',
                      resolve_default: view.defaults.length > 1 ? initial.chosen : undefined,
                      members: [...new Set(payeeRows.map((row) => row.payee))],
                      revision: view.revision,
                      unique_name: !joins && draft.name !== initial.owner,
                      category_id: label ? selected : undefined,
                      recategorize: include,
                    });
                }}
              />
            )}
          </View>
        </View>
      </View>
      {pickCategory && (
        <CategorySheet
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
            <View style={mobile ? r.stack : r.wrap}>
              <Pressable
                style={[r.inline, !mobile && r.flex, { minWidth: 160 }]}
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
