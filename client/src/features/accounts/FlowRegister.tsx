import { useMemo, useState } from 'react';
import { FlatList, Pressable, View, Text, StyleSheet, TextInput, useWindowDimensions } from 'react-native';
import { useRouter } from 'expo-router';
import type { Budget, Transaction } from '@/domain/types';
import { colors as c } from '@/ui/theme';
import { Action, Choice, Segments, Glyph, BankMark, Merchant, r } from '@/ui/ReviewControls';
import { useMoneyFormat } from '@/ui/moneyFormat';
import { useAppDispatch, useAppSelector } from '@/state/hooks';
import { selectPlanEdits } from '@/state/planEdits';
import { redoPlanEdit, undoPlanEdit } from '@/state/planEditsThunks';
import { flowRows, type FlowMode } from './flows.logic';
import { t } from './i18n';

export function FlowHeader({
  budget,
  selected,
  totals,
  mode,
  change,
  search,
  onSearch,
  add,
  importFile,
  filters,
  toggleFilters,
  unapproved,
  review,
  tools,
}: {
  budget: Budget;
  selected: string | null;
  totals: { cleared: number; uncleared: number; working: number };
  mode: FlowMode;
  change: (mode: FlowMode) => void;
  search: string;
  onSearch: (s: string) => void;
  add: () => void;
  importFile: () => void;
  filters: boolean;
  toggleFilters: () => void;
  unapproved: number;
  review: () => void;
  tools: () => void;
}) {
  const { formatMoney } = useMoneyFormat();
  const router = useRouter();
  const dispatch = useAppDispatch();
  const edits = useAppSelector((s) => selectPlanEdits(s));
  const phone = useWindowDimensions().width < 970;
  const [more, expand] = useState(false);
  const grouped = mode !== 'title';
  const account = (
    <Choice
      label={t('flow.accounts')}
      value={selected ?? ''}
      options={[['', t('header.allAccounts')], ...budget.accounts.map((a) => [a.id, a.name] as const)]}
      pick={(id) => router.replace(id ? { pathname: '/accounts', params: { account: id } } : '/accounts')}
    />
  );
  const balances = (
    <View style={[r.panel, r.inline, { padding: phone ? 10 : 16, gap: phone ? 5 : 13 }]}>
      {(
        [
          ['wallet-outline', t('flow.cleared'), totals.cleared],
          ['clock-time-three-outline', t('flow.pending'), totals.uncleared],
          ['layers-outline', t('flow.working'), totals.working],
        ] as const
      ).map(([icon, label, amount], i) => (
        <View key={label} style={[r.flex, r.inline, { gap: phone ? 4 : 12 }]}>
          {i > 0 && <Text style={r.sub}>{i === 1 ? (amount < 0 ? '−' : '+') : '='}</Text>}
          {!phone && <Glyph name={icon} size={27} color={c.indigo3} />}
          <View style={r.flex}>
            <Text style={r.note}>{label}</Text>
            <Text adjustsFontSizeToFit numberOfLines={1} style={[r.amount, { fontSize: phone ? 12 : 20 }]}>
              {formatMoney(i === 1 ? Math.abs(amount) : amount)}
            </Text>
          </View>
        </View>
      ))}
    </View>
  );
  const views = (
    <View style={[r.inline, phone && { flexWrap: 'wrap' }]}>
      <View style={phone ? { width: '100%' } : { width: 300 }}>
        <Segments
          value={grouped ? 'group' : 'list'}
          choices={[
            ['list', t('flow.title')],
            ['group', t('flow.group')],
          ]}
          pick={(k) => change(k === 'list' ? 'title' : 'party')}
        />
      </View>
      {grouped && (
        <View style={phone ? { width: '100%' } : { flex: 1, maxWidth: 330 }}>
          <Choice
            label={t('flow.by')}
            value={mode}
            options={(['party', 'payee', 'source', 'target', 'document', 'bank'] as const).map((k) => [
              k,
              t('flow.by') +
                ' · ' +
                {
                  party: t('flow.party'),
                  payee: t('flow.payee'),
                  source: t('flow.source'),
                  target: t('flow.target'),
                  document: t('flow.doc'),
                  bank: t('flow.bank'),
                }[k],
            ])}
            pick={(k) => change(k as FlowMode)}
          />
        </View>
      )}
      {!phone && <View style={r.flex} />}
      {!phone && unapproved > 0 && (
        <Action
          small
          icon="check-circle-outline"
          label={t('header.toApprove', { count: unapproved })}
          onPress={review}
        />
      )}
    </View>
  );
  const actions = (
    <>
      <Action
        icon="undo"
        iconOnly
        label={t('toolbar.undo')}
        disabled={!edits.past.length}
        onPress={() => void dispatch(undoPlanEdit())}
      />
      <Action
        icon="redo"
        iconOnly
        label={t('toolbar.redo')}
        disabled={!edits.future.length}
        onPress={() => void dispatch(redoPlanEdit())}
      />
      <Action icon="table" label={t('flow.register')} onPress={tools} />
    </>
  );
  return (
    <View style={r.stack}>
      <View style={r.inline}>
        <Text style={[r.title, r.flex, phone && { fontSize: 24 }]}>{t('flow.title')}</Text>
        {!phone && <Action icon="tray-arrow-down" label={t('action.import')} onPress={importFile} />}
        <Action active icon="plus" label={t('toolbar.addTransaction')} iconOnly={phone} onPress={add} />
        {phone && <Action icon="dots-horizontal" iconOnly label={t('flow.more')} onPress={() => expand(!more)} />}
      </View>
      {phone && more && (
        <View style={r.wrap}>
          <Action icon="tray-arrow-down" label={t('action.import')} onPress={importFile} />
          {actions}
          {unapproved > 0 && <Action label={t('header.toApprove', { count: unapproved })} onPress={review} />}
        </View>
      )}
      {(!phone || more) && balances}
      {phone && account}
      {phone && views}
      <View style={r.inline}>
        {!phone && <View style={{ width: 185 }}>{account}</View>}
        <View style={[r.inline, r.field, r.flex]}>
          <Glyph name="magnify" size={21} />
          <TextInput
            style={[r.flex, { color: c.text, fontSize: 14 }]}
            value={search}
            onChangeText={onSearch}
            accessibilityLabel={t('toolbar.searchLabel')}
            placeholder={t('toolbar.searchLabel')}
            placeholderTextColor={c.muted}
          />
        </View>
        <Action
          icon="filter-outline"
          iconOnly={phone}
          label={t('flow.filters')}
          accent={filters}
          onPress={toggleFilters}
        />
        {!phone && actions}
      </View>
      {!phone && views}
    </View>
  );
}
function Check({ value, toggle, label }: { value: boolean; toggle: () => void; label: string }) {
  return (
    <Pressable
      accessibilityRole="checkbox"
      accessibilityLabel={label}
      accessibilityState={{ checked: value }}
      hitSlop={7}
      onPress={toggle}
    >
      <Glyph
        name={value ? 'checkbox-marked' : 'checkbox-blank-outline'}
        size={21}
        color={value ? c.violetLight : c.muted}
      />
    </Pressable>
  );
}
export function FlowRegister({
  budget,
  rows,
  mode,
  selected,
  toggle,
  edit,
  all,
  toggleAll,
}: {
  budget: Budget;
  rows: Transaction[];
  mode: FlowMode;
  selected: ReadonlySet<string>;
  toggle: (id: string) => void;
  edit: (tx: Transaction) => void;
  all: boolean;
  toggleAll: () => void;
}) {
  const { formatMoney, formatDateShort, formatDate } = useMoneyFormat();
  const router = useRouter();
  const [open, setOpen] = useState(''),
    [detail, setDetail] = useState('');
  const phone = useWindowDimensions().width < 970;
  const accounts = useMemo(() => new Map(budget.accounts.map((a) => [a.id, a.name])), [budget.accounts]);
  const categories = useMemo(() => new Map(budget.categories.map((a) => [a.id, a.name])), [budget.categories]);
  const data = useMemo(() => flowRows(rows, mode, accounts, t('flow.unknown')), [rows, mode, accounts]);
  const grouped = mode !== 'title';
  const visible = data.flatMap((group) => [
    ...(grouped ? [{ key: group.key, group, entry: null }] : []),
    ...(!grouped || open === group.key ? group.items.map((entry) => ({ key: entry.tx.id, entry, group })) : []),
  ]);
  function create(items: Transaction[]) {
    router.push({ pathname: '/categorize', params: { entry: items.map((tx) => tx.id).join(',') } } as never);
  }
  return (
    <View style={[r.flex, !phone && !grouped && s.table]}>
      {!phone && !grouped && (
        <View style={[r.inline, s.row, { backgroundColor: c.card2 }]}>
          <Check label={t('flow.select')} value={all} toggle={toggleAll} />
          <Text style={[r.bold, s.date]}>{t('flow.date')}</Text>
          <Text style={[r.bold, r.flex]}>{t('flow.source')}</Text>
          <Glyph name="arrow-right" />
          <Text style={[r.bold, r.flex]}>{t('flow.target')}</Text>
          <Text style={[r.bold, r.flex]}>{t('flow.category')}</Text>
          <Text style={[s.amount, r.bold]}>{t('flow.amount')}</Text>
          <View style={{ width: 22 }} />
        </View>
      )}
      <FlatList
        data={visible}
        extraData={selected}
        keyExtractor={(x) => x.key}
        contentContainerStyle={{ paddingBottom: 30 }}
        renderItem={({ item: { entry, group }, index }) => {
          if (!entry) {
            const first = group.items[0].tx;
            const own = !!first.transferAccountId;
            const expanded = open === group.key;
            const doc = mode === 'document' || (mode === 'party' && !first.accountKey);
            const suffix = doc ? first.documentSuffix : first.accountSuffix;
            const strong =
              mode === 'party'
                ? first.counterpartyKey
                : mode === 'bank'
                  ? first.accountKey
                  : mode === 'document'
                    ? first.documentKey
                    : null;
            const evidence = own
              ? t('flow.own')
              : strong
                ? (first.inflow ? t('flow.payer') : t('flow.receiver')) +
                  (suffix ? ' · ' + (doc ? t('flow.doc') : t('flow.bank')) + ' •••• ' + suffix : '')
                : mode === 'source'
                  ? t('flow.source')
                  : mode === 'target'
                    ? t('flow.target')
                    : t('flow.payee');
            return (
              <View
                style={[
                  r.item,
                  { marginTop: 9, padding: phone ? 12 : 16 },
                  expanded && r.selected,
                  expanded && { borderBottomLeftRadius: 0, borderBottomRightRadius: 0 },
                ]}
              >
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ expanded }}
                  style={r.inline}
                  onPress={() => setOpen(expanded ? '' : group.key)}
                >
                  {own ? <Glyph name="swap-horizontal" size={28} /> : <Merchant name={group.title} size={28} />}
                  <View style={[r.flex, { gap: 4 }]}>
                    <Text style={[r.sub, { fontSize: phone ? 16 : 19 }]}>{group.title}</Text>
                    <Text style={r.note}>{evidence}</Text>
                  </View>
                  {!phone && (
                    <Text style={[r.bold, { paddingHorizontal: 20 }]}>
                      {group.items.length} {t('flow.count')}
                    </Text>
                  )}
                  {!phone && (
                    <Text style={[r.amount, { fontSize: 18 }, !own && group.amount > 0 && s.green]}>
                      {formatMoney(own ? Math.abs(group.amount) : group.amount)}
                    </Text>
                  )}
                  <Glyph name={expanded ? 'chevron-up' : 'chevron-down'} />
                </Pressable>
                {phone && (
                  <View style={r.inline}>
                    <Text style={[r.bold, r.flex]}>
                      {group.items.length} {t('flow.count')}
                    </Text>
                    <Text style={[r.amount, !own && group.amount > 0 && s.green]}>
                      {formatMoney(own ? Math.abs(group.amount) : group.amount)}
                    </Text>
                  </View>
                )}
                {expanded && !own && (
                  <View style={!phone && { alignSelf: 'flex-start' }}>
                    <Action
                      accent
                      small
                      icon="plus"
                      label={t('flow.newRule')}
                      onPress={() => create(group.items.map((item) => item.tx))}
                    />
                  </View>
                )}
              </View>
            );
          }
          const { tx, from, to, direction } = entry;
          const own = !!tx.transferAccountId;
          const category = own ? t('flow.own') : (categories.get(tx.categoryId ?? '') ?? t('flow.blank'));
          const active = detail === tx.id;
          const last = visible[index + 1]?.entry == null;
          return (
            <View>
              {phone && !grouped && visible[index - 1]?.entry?.tx.date !== tx.date && (
                <Text style={[r.eyebrow, { paddingVertical: 10 }]}>{formatDate(tx.date)}</Text>
              )}
              <View
                style={[
                  s.row,
                  phone && !grouped && s.phoneCard,
                  grouped && s.child,
                  grouped && last && s.last,
                  (selected.has(tx.id) || active) && r.selected,
                ]}
              >
                <View style={r.inline}>
                  <Check label={direction} value={selected.has(tx.id)} toggle={() => toggle(tx.id)} />
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={direction}
                    onPress={() => setDetail(active ? '' : tx.id)}
                    style={[r.flex, r.inline]}
                  >
                    {!phone && <Text style={[r.note, s.date]}>{formatDateShort(tx.date)}</Text>}
                    {phone || grouped ? (
                      <>
                        <BankMark name={accounts.get(tx.accountId) ?? ''} />
                        <View style={r.flex}>
                          <Text style={r.bold}>{direction}</Text>
                          <Text style={r.note}>
                            {grouped
                              ? (phone ? formatDateShort(tx.date) + ' · ' : '') + (tx.bankText || category)
                              : category}
                          </Text>
                        </View>
                      </>
                    ) : (
                      <>
                        <Text style={[r.bold, r.flex]} numberOfLines={2}>
                          {from}
                        </Text>
                        <Glyph name="arrow-right" color={c.muted} />
                        <Text style={[r.sub, r.flex]} numberOfLines={2}>
                          {to}
                        </Text>
                        <View style={[r.inline, r.flex]}>
                          {own ? <Glyph name="swap-horizontal" /> : <Merchant name={tx.payee || category} size={18} />}
                          <Text style={[r.flex, category === t('flow.blank') ? r.note : r.bold]} numberOfLines={2}>
                            {category}
                          </Text>
                        </View>
                      </>
                    )}
                    <Text style={[r.amount, !phone && s.amount, !own && !!tx.inflow && s.green]}>
                      {formatMoney(own ? tx.inflow + tx.outflow : tx.inflow - tx.outflow)}
                    </Text>
                  </Pressable>
                  <Pressable
                    hitSlop={6}
                    accessibilityRole="button"
                    accessibilityLabel={t('flow.more')}
                    onPress={() => setDetail(active ? '' : tx.id)}
                  >
                    <Glyph name="dots-horizontal" size={22} />
                  </Pressable>
                </View>
                {active && (
                  <View style={{ gap: 9, paddingLeft: phone ? 0 : 30, paddingTop: 12 }}>
                    <Text style={r.bold}>
                      {tx.counterpartyName || t('flow.original')} · {tx.bankText || tx.payee || t('flow.unknown')}
                    </Text>
                    {tx.documentSuffix && (
                      <Text style={r.note}>
                        {t('flow.doc')} •••• {tx.documentSuffix}
                      </Text>
                    )}
                    <View style={r.wrap}>
                      {!own && !!(tx.bankText || tx.payee) && (
                        <Action icon="plus" small accent label={t('flow.rule')} onPress={() => create([tx])} />
                      )}
                      <Action small icon="pencil-outline" label={t('flow.edit')} onPress={() => edit(tx)} />
                    </View>
                  </View>
                )}
              </View>
            </View>
          );
        }}
      />
    </View>
  );
}
const s = StyleSheet.create({
  table: { borderColor: c.reviewLine, borderWidth: 1, borderRadius: 12, overflow: 'hidden', backgroundColor: c.review },
  green: { color: c.mint },
  date: { width: 76 },
  amount: { minWidth: 106, textAlign: 'right' },
  row: { paddingHorizontal: 13, paddingVertical: 14, borderBottomWidth: 1, borderColor: c.border2 },
  phoneCard: { borderWidth: 1, borderRadius: 10, marginBottom: 7, paddingHorizontal: 9, backgroundColor: c.review },
  child: { backgroundColor: c.review, borderLeftWidth: 1, borderRightWidth: 1, borderColor: c.violetLine },
  last: { borderBottomLeftRadius: 10, borderBottomRightRadius: 10 },
});
