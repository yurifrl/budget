import { useRef, useState, type ComponentRef } from 'react';
import { View, Text, TextInput, Pressable, ScrollView, StyleSheet } from 'react-native';
import type { MergeItem } from '@shared/contracts/categorize';
import { SelectionCheckbox } from '@/ui/SelectionCheckbox';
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
  isSinglePayee,
  manualGroup,
  payeeSection,
} from './review.logic';
import { t } from './i18n';
import { ConsolidationSheet } from './ConsolidationSheet';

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
  const [checked, check] = useState<string[]>([]);
  const scroll = useRef<ComponentRef<typeof ScrollView>>(null);
  const { formatMoney, formatDateShort } = useMoneyFormat();
  const reset = () => {
    check([]);
    more(60);
    scroll.current?.scrollTo({ y: 0, animated: false });
  };
  const [confirm, show] = useState(false);
  const labels = new Map(categories.map((x) => [x.id, x.label]));
  const marks = new Set(checked);
  const ready = rows.filter((row) => row.ready);
  const selected = rows.filter((row) => marks.has(row.key));
  const all = ready.length > 0 && ready.every((row) => marks.has(row.key));
  const batch = selected[0]?.ready;
  const toggle = (key: string) =>
    check((prev) => (prev.includes(key) ? prev.filter((id) => id !== key) : [...prev, key]));
  const combined = batch ? undefined : manualGroup(selected);
  const action = () => {
    if (batch) show(true);
    else if (combined) {
      start(combined);
      check([]);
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
      {ready.length > 0 && !all && !selected.length && (
        <View style={r.inline}>
          <Action
            small
            fill
            accent
            icon="checkbox-multiple-blank-outline"
            label={t('batch.select') + ' · ' + ready.length}
            disabled={busy || !ready.length}
            onPress={() => check(ready.map((x) => x.key))}
          />
        </View>
      )}
      {!!selected.length && (
        <View style={r.inline}>
          <Action small icon="close" iconOnly label={t('batch.clear')} onPress={() => check([])} />
          {batch && !all && (
            <Action
              small
              icon="checkbox-multiple-blank-outline"
              label={t('source.all')}
              onPress={() => check(ready.map((x) => x.key))}
            />
          )}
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
                check([]);
              }}
            />
          )}
        </View>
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
          const marked = marks.has(key);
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
                </View>
              )}
              <View style={[r.inline, styles.row, marked && styles.marked, active && r.selected]}>
                <SelectionCheckbox
                  checked={marked}
                  marginRight={0}
                  emphasized
                  label={name}
                  disabled={
                    busy ||
                    !count ||
                    (!eligible && !isSinglePayee(g)) ||
                    (!marked && !!selected.length && batch !== eligible)
                  }
                  onToggle={() => toggle(key)}
                />
                <Pressable
                  style={[r.inline, r.flex, { minHeight: 52 }]}
                  accessibilityRole="button"
                  accessibilityState={{ selected: active }}
                  accessibilityLabel={name + ' · ' + summary}
                  onPress={() => choose(key)}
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
      {confirm && (
        <ConsolidationSheet
          budgetId={budgetId}
          categories={categories}
          busy={busy || !selected.every((row) => row.ready)}
          entries={selected.map(({ draft, members, count }) => ({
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
              selected.map((row) => row.key),
            );
            show(false);
            check([]);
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
