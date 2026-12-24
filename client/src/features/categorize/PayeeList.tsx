import { useRef, useState, type ComponentRef } from 'react';
import { View, Text, TextInput, Pressable, ScrollView, StyleSheet } from 'react-native';
import type { MergeItem } from '@shared/contracts/categorize';
import { SelectionCheckbox } from '@/ui/SelectionCheckbox';
import { Action, Glyph, r, Sheet, Segments } from '@/ui/ReviewControls';
import { colors } from '@/ui/theme';
import { ConfidencePercent, PayeeDot } from './CategorizeBits';
import { useMoneyFormat } from '@/ui/moneyFormat';
import { milliToCents } from '@/budget/data/mapping';
import { type Draft, type Queue, type PayeeRow, type PayeeFilter, manualGroup } from './review.logic';
import { t } from './i18n';

export function PayeeList({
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
  merge,
  search,
  filter,
}: {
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
  merge: (items: MergeItem[], keys: string[]) => void;
  search: string;
  filter: (value: string) => void;
}) {
  const [checked, check] = useState<string[]>([]);
  const scroll = useRef<ComponentRef<typeof ScrollView>>(null);
  const { formatMoney } = useMoneyFormat();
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
        mobile ? [r.flex, r.stack] : [r.panel, { width: '32%', minWidth: 292, maxWidth: 428, padding: 14, gap: 11 }],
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
      {!all && !selected.length && (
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
        </View>
      )}
      <ScrollView
        ref={scroll}
        testID="payee-group-list"
        style={r.paneScroll}
        contentContainerStyle={{ gap: 10, paddingBottom: 18 }}
        keyboardShouldPersistTaps="handled"
      >
        {rows.slice(0, limit).map(({ key, draft: g, ready: eligible, count, members, amount }, i) => {
          const name = g.name || t('group.new');
          const active = current === key;
          const marked = marks.has(key);
          const manual = key.startsWith('draft:') || key.startsWith('entry:');
          const source = g.ai
            ? t('review.jev')
            : manual
              ? t('review.draft')
              : g.source === 'jev'
                ? t('source.jev')
                : g.source === 'user'
                  ? t('source.user')
                  : t('source.auto');
          const category =
            !g.chosen && g.category_id && g.category_confidence != null ? labels.get(g.category_id) : undefined;
          const summary = [
            source,
            members.length > 1 ? members.length + ' ' + t('review.members') : '',
            t('group.payments', { count }),
          ]
            .filter(Boolean)
            .join(' · ');
          return (
            <View key={key} style={{ gap: 10 }}>
              {(i === 0 || i === ready.length) && (
                <View style={[r.inline, { paddingVertical: 4 }]}>
                  <View style={{ width: 15, height: 1, backgroundColor: colors.reviewLine }} />
                  <Text style={r.eyebrow}>
                    {eligible ? t('batch.ready') : ready.length ? t('batch.other') : t('batch.review')}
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
                    (!eligible && members.length !== 1) ||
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
                    {(eligible || g.source !== 'auto') && (
                      <View style={[r.inline, { gap: 4 }]}>
                        <Glyph
                          name={g.source === 'jev' ? 'creation' : 'pencil-outline'}
                          size={14}
                          color={colors.violetLight}
                        />
                        <Text numberOfLines={1} style={[r.note, r.flex, { color: colors.violetLight }]}>
                          {source}
                        </Text>
                      </View>
                    )}
                    {members.length > 1 && (
                      <Text style={r.note} numberOfLines={2}>
                        {members.join(' · ')}
                      </Text>
                    )}
                    {category && (
                      <View style={[r.inline, { gap: 4 }]}>
                        <Glyph name="tag-outline" size={14} color={colors.mint} />
                        <Text numberOfLines={1} style={[r.note, r.flex, { color: colors.mint }]}>
                          {category.split(' / ').pop()}
                        </Text>
                        <ConfidencePercent confidence={g.category_confidence!} />
                      </View>
                    )}
                  </View>
                  <View style={{ alignItems: 'flex-end', gap: 4 }}>
                    <Text style={[r.note, { fontSize: 14, fontVariant: ['tabular-nums'] }]}>{count}</Text>
                    {g.confidence != null && <ConfidencePercent confidence={g.confidence} />}
                    {members.length > 1 && (
                      <Text style={[r.bold, { fontSize: 12 }]}>{formatMoney(milliToCents(Math.abs(amount)))}</Text>
                    )}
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
        <Sheet
          title={t('batch.merge')}
          close={() => show(false)}
          footer={
            <View style={r.inline}>
              <Action fill label={t('review.cancel')} onPress={() => show(false)} />
              <Action
                fill
                active
                label={t('batch.merge') + ' · ' + selected.length}
                disabled={busy || !selected.length || !selected.every((row) => row.ready)}
                onPress={() => {
                  merge(
                    selected.map(({ draft, members }) => ({
                      name: draft.name,
                      source: draft.ai ? 'jev' : 'user',
                      rules: draft.rules,
                      members,
                      include_categorized: false,
                    })),
                    selected.map((row) => row.key),
                  );
                  show(false);
                  check([]);
                }}
              />
            </View>
          }
        >
          <Text style={r.bold}>{t('batch.explain')}</Text>
          {selected.map(({ key, draft, members, count }) => (
            <View style={r.item} key={key}>
              <View style={r.inline}>
                <PayeeDot name={draft.name} />
                <Text style={[r.bold, r.flex]}>{draft.name}</Text>
                <Text style={r.note}>{draft.ai ? t('review.jev') : t('batch.manual')}</Text>
              </View>
              <Text style={r.note}>{members.join(' · ')}</Text>
              <Text style={r.bold}>{t('group.payments', { count })}</Text>
            </View>
          ))}
        </Sheet>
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
