import { useMemo, useRef, useState, type ComponentRef } from 'react';
import { View, Text, TextInput, Pressable, ScrollView, StyleSheet } from 'react-native';
import type { MergeItem } from '@shared/contracts/categorize';
import { SelectionCheckbox } from '@/ui/SelectionCheckbox';
import { noShiftTextSelect, useRowSelection } from '@/ui/useRowSelection';
import { Action, Glyph, r, Segments } from '@/ui/ReviewControls';
import { colors } from '@/ui/theme';
import { ConfidencePercent, PayeeDot } from './CategorizeBits';
import { useMoneyFormat } from '@/ui/moneyFormat';
import { milliToCents } from '@/budget/data/mapping';
import {
  type Draft,
  type Queue,
  type PayeeRow,
  type PayeeFilter,
  isSelectablePayee,
  MAX_GROUP_PAYEES,
  payeeSelection,
  payeeSection,
} from './review.logic';
import { t } from './i18n';
import { ConsolidationSheet } from './ConsolidationSheet';

function SelectionBar({
  selection,
  count,
  total,
  busy,
  mobile,
}: {
  selection: ReturnType<typeof useRowSelection>;
  count: number;
  total: number;
  busy: boolean;
  mobile: boolean;
}) {
  if (!total) return null;
  return (
    <View style={r.inline}>
      {!selection.allSelected && (
        <Action
          small
          accent
          icon="checkbox-multiple-blank-outline"
          label={t('select.allShort')}
          count={total}
          disabled={busy}
          onPress={selection.toggleAll}
        />
      )}
      {count ? (
        <>
          <Text style={[r.note, r.flex]}>{t('select.count', { count, total })}</Text>
          <Action
            small
            icon="close"
            iconOnly={!selection.allSelected}
            label={t('batch.clear')}
            onPress={selection.clear}
          />
        </>
      ) : (
        !mobile && process.env.EXPO_OS === 'web' && <Text style={[r.note, r.flex]}>{t('select.hint')}</Text>
      )}
    </View>
  );
}

export function PayeeList({
  budgetId,
  hidden,
  mobile,
  busy,
  loading,
  rows,
  categories,
  source,
  setSource,
  limit,
  more,
  current,
  choose,
  start,
  suggest,
  merge,
  search,
  filter,
}: {
  budgetId: string;
  hidden: boolean;
  mobile: boolean;
  busy: boolean;
  loading: boolean;
  rows: PayeeRow[];
  categories: Queue['categories'];
  source: PayeeFilter;
  setSource: (v: PayeeFilter) => void;
  limit: number;
  more: (n: number) => void;
  current?: string;
  choose: (key: string) => void;
  start: (d?: Draft) => void;
  suggest: (names: string[]) => void;
  merge: (items: MergeItem[], keys: string[]) => void;
  search: string;
  filter: (value: string) => void;
}) {
  const scroll = useRef<ComponentRef<typeof ScrollView>>(null);
  const { formatMoney, formatDateShort } = useMoneyFormat();
  // The render limit only controls how many cards are mounted.
  const selectable = useMemo(() => rows.filter(isSelectablePayee), [rows]);
  const selection = useRowSelection({
    rows: useMemo(() => selectable.map(({ key }) => ({ id: key })), [selectable]),
    scopeKey: source + ':' + search,
    prune: true,
  });
  const reset = () => {
    selection.clear();
    more(60);
    scroll.current?.scrollTo({ y: 0, animated: false });
  };
  const [confirm, show] = useState(false);
  const labels = new Map(categories.map((x) => [x.id, x.label]));
  const ready = selectable.filter((row) => row.ready);
  const { selected, proposals, payees, mixed, combined } = payeeSelection(selectable, selection.selectedIds);
  const batch = proposals.length > 0 && !mixed;
  const canSelectReady = proposals.length < ready.length && ready.length < selectable.length;
  const selectOnly = (subset: PayeeRow[]) => selection.selectOnly(subset.map(({ key }) => key));
  const action = () => {
    if (batch) show(true);
    else if (combined) {
      start(combined);
      selection.clear();
    }
  };
  return (
    <View
      style={[
        r.pane,
        hidden && { display: 'none' },
        mobile ? [r.flex, r.stack] : [r.panel, { width: '32%', minWidth: 340, maxWidth: 428, padding: 14, gap: 11 }],
      ]}
    >
      <View style={r.inline}>
        <Text style={[r.heading, r.flex]}>{t('group.groups')}</Text>
        <Text style={r.note}>{rows.length}</Text>
        {mobile && <Action small icon="plus" label={t('group.new')} onPress={() => start()} />}
      </View>
      <View style={r.line}>
        <Segments
          value={source}
          choices={[
            ['all', t('source.all')],
            ['auto', t('source.auto')],
            ['jev', t('source.jev')],
            ['user', t('source.user')],
          ]}
          pick={(value) => {
            setSource(value);
            reset();
          }}
        />
      </View>
      <View style={r.field}>
        <View style={r.inline}>
          <Glyph name="magnify" />
          <TextInput
            style={[r.flex, { color: colors.text, fontSize: 15 }]}
            placeholderTextColor={colors.muted}
            placeholder={t('group.search')}
            accessibilityLabel={t('group.search')}
            value={search}
            onChangeText={(v) => {
              filter(v);
              reset();
            }}
          />
        </View>
      </View>
      <SelectionBar
        selection={selection}
        total={selectable.length}
        count={selected.length}
        busy={busy}
        mobile={mobile}
      />
      {mixed ? (
        <View style={r.inline}>
          <Action
            small
            fill
            label={t('batch.onlyProposals')}
            count={proposals.length}
            disabled={busy}
            onPress={() => selectOnly(proposals)}
          />
          <Action
            small
            fill
            label={t('batch.onlyPayees')}
            count={payees.length}
            disabled={busy}
            onPress={() => selectOnly(payees)}
          />
        </View>
      ) : payees.length > MAX_GROUP_PAYEES ? (
        <Text style={r.note}>{t('batch.limit', { max: MAX_GROUP_PAYEES })}</Text>
      ) : (
        !!selected.length && (
          <View style={r.inline}>
            <Action
              active
              small
              fill
              icon="call-merge"
              label={(batch ? t('batch.merge') : t('batch.group')) + ' · ' + selected.length}
              onPress={action}
              disabled={busy || (!batch && !combined)}
            />
            {combined?.members && (
              <Action
                small
                accent
                icon="creation"
                label={t('group.ask')}
                disabled={busy}
                onPress={() => {
                  suggest(combined.members!);
                  selection.clear();
                }}
              />
            )}
          </View>
        )
      )}
      <ScrollView
        ref={scroll}
        testID="payee-group-list"
        style={r.paneScroll}
        contentContainerStyle={{ gap: 10, paddingBottom: 18 }}
        keyboardShouldPersistTaps="handled"
      >
        {rows.slice(0, limit).map((row, i) => {
          const { key, draft: g, ready: eligible, count, pending, members, amount, lastDate, assignedCategory } = row;
          const section = payeeSection(row);
          const auto = section === 'auto';
          const name = g.name || t('group.new');
          const active = current === key;
          const selectableRow = isSelectablePayee(row);
          const disabled = busy || !selectableRow;
          const marked = selectableRow && selection.selectedIds.has(key);
          const manual = key.startsWith('draft:') || key.startsWith('entry:');
          const source = g.ai
            ? t('review.jev')
            : manual
              ? t('review.draft')
              : g.source === 'jev'
                ? t('source.consolidatedJev')
                : g.source === 'user'
                  ? t('source.consolidatedUser')
                  : t('source.auto');
          const recommended = !g.chosen && g.category_confidence != null;
          const category = labels.get(
            g.chosen ?? (recommended ? g.category_id : (assignedCategory ?? g.category_id)) ?? '',
          );
          const paymentStatus = pending ? t('group.pending', { count: pending }) : t('group.categorized');
          const aliases = members.length > 1 ? members : (g.aliases?.filter((alias) => alias !== name) ?? []);
          const total = formatMoney(milliToCents(Math.abs(amount)));
          const summary = [
            source,
            members.length > 1 ? members.length + ' ' + t('review.members') : '',
            t('group.payments', { count }),
            total,
            paymentStatus,
            category,
          ]
            .filter(Boolean)
            .join(' · ');
          return (
            <View key={key} style={{ gap: 10 }}>
              {(i === 0 || payeeSection(rows[i - 1]) !== section) && (
                <View style={[r.inline, { paddingVertical: 4 }]}>
                  <View style={{ width: 15, height: 1, backgroundColor: colors.reviewLine }} />
                  <Text style={r.eyebrow}>
                    {eligible ? t('batch.ready') : auto ? t('source.auto') : t('batch.review')}
                  </Text>
                  <View style={[r.flex, { height: 1, backgroundColor: colors.reviewLine }]} />
                  {eligible && canSelectReady && (
                    <Action
                      small
                      iconOnly
                      icon="checkbox-multiple-blank-outline"
                      label={t('batch.select')}
                      count={ready.length}
                      disabled={busy}
                      onPress={() => selectOnly(ready)}
                    />
                  )}
                </View>
              )}
              <View
                style={[r.inline, styles.row, marked && styles.marked, active && r.selected]}
                {...noShiftTextSelect}
                onContextMenu={(event) => {
                  // macOS sends Ctrl + primary click as a context menu instead of a click.
                  const mouse = event.nativeEvent;
                  if (disabled || !(mouse instanceof MouseEvent) || !mouse.ctrlKey || mouse.button !== 0) return;
                  event.preventDefault();
                  selection.toggleRow(key, mouse.shiftKey);
                }}
              >
                <SelectionCheckbox
                  checked={marked}
                  marginRight={0}
                  emphasized
                  label={name}
                  disabled={disabled}
                  onToggle={(event) => {
                    if (selection.pressRow(key, event) === 'open') selection.toggleRow(key);
                  }}
                />
                <Pressable
                  style={[r.inline, r.flex, { minHeight: 52 }]}
                  accessibilityRole="button"
                  accessibilityState={{ selected: active }}
                  accessibilityLabel={name + ' · ' + summary}
                  onPress={(event) => {
                    if (selection.pressRow(key, event, { disabled, anchorOnOpen: true }) === 'open') choose(key);
                  }}
                >
                  <PayeeDot name={name} />
                  <View style={[r.flex, { gap: 3, paddingVertical: 9 }]}>
                    <Text numberOfLines={2} style={r.bold}>
                      {name}
                    </Text>
                    <View style={[r.inline, { gap: 4 }]}>
                      <Glyph
                        name={auto ? 'layers-outline' : g.source === 'jev' ? 'creation' : 'pencil-outline'}
                        size={14}
                        color={auto ? colors.blue : colors.violetLight}
                      />
                      <Text
                        numberOfLines={1}
                        style={[r.note, { flexShrink: 1, color: auto ? colors.blue : colors.violetLight }]}
                      >
                        {source}
                      </Text>
                      {auto && lastDate && <Text style={r.note}>· {formatDateShort(lastDate)}</Text>}
                    </View>
                    {!!aliases.length && (
                      <Text style={r.note} numberOfLines={2}>
                        {aliases.join(' · ')}
                      </Text>
                    )}
                    {(auto || pending < count) && <Text style={r.note}>{paymentStatus}</Text>}
                    {category && (
                      <View style={[r.inline, { gap: 4 }]}>
                        <Glyph name="tag-outline" size={14} color={colors.mint} />
                        <Text numberOfLines={1} style={[r.note, r.flex, { color: colors.mint }]}>
                          {category.split(' / ').pop()}
                        </Text>
                        {recommended && <ConfidencePercent confidence={g.category_confidence!} />}
                      </View>
                    )}
                  </View>
                  <View style={{ alignItems: 'flex-end', gap: 4 }}>
                    <Text style={[r.note, { fontSize: 14, fontVariant: ['tabular-nums'] }]}>{count}</Text>
                    {g.confidence != null && <ConfidencePercent confidence={g.confidence} />}
                    <Text style={[r.bold, { fontSize: 12, fontVariant: ['tabular-nums'] }]}>{total}</Text>
                  </View>
                </Pressable>
              </View>
            </View>
          );
        })}
        {rows.length > limit && <Action label={t('group.more')} onPress={() => more(limit + 60)} />}
        {!rows.length && <Text style={r.note}>{loading ? t('queue.loading') : t('group.empty')}</Text>}
      </ScrollView>
      {confirm && batch && (
        <ConsolidationSheet
          budgetId={budgetId}
          categories={categories}
          busy={busy}
          entries={proposals.map(({ draft, members, count }) => ({
            count,
            confidence: draft.confidence,
            item: {
              name: draft.name,
              source: draft.ai ? 'jev' : 'user',
              rules: draft.rules,
              payee_names: draft.payee_names,
              members,
              include_categorized: !!draft.hasHistory,
            },
          }))}
          close={() => show(false)}
          confirm={(items) => {
            merge(
              items,
              proposals.map((row) => row.key),
            );
            show(false);
            selection.clear();
          }}
        />
      )}
    </View>
  );
}
const styles = StyleSheet.create({
  row: {
    backgroundColor: colors.card2,
    borderWidth: 1,
    borderColor: colors.border2,
    borderRadius: 10,
    paddingLeft: 8,
    paddingRight: 13,
    gap: 6,
  },
  marked: { borderColor: colors.violetLine },
});
