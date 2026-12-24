import { useState } from 'react';
import { View, Text, TextInput, Pressable, ScrollView, StyleSheet } from 'react-native';
import type { MergeItem } from '@shared/contracts/categorize';
import { SelectionCheckbox } from '@/ui/SelectionCheckbox';
import { Action, Glyph, r, Sheet } from '@/ui/ReviewControls';
import { colors } from '@/ui/theme';
import { ConfidencePercent, PayeeDot } from './CategorizeBits';
import { type Draft, type Queue, mergeRows, manualGroup } from './review.logic';
import { t } from './i18n';

export function PayeeList({
  mobile,
  busy,
  loading,
  list,
  groups,
  current,
  choose,
  start,
  merge,
  search,
  filter,
}: {
  mobile: boolean;
  busy: boolean;
  loading: boolean;
  list: [string, Draft][];
  groups: Queue['groups'];
  current?: string;
  choose: (key: string) => void;
  start: (d?: Draft) => void;
  merge: (items: MergeItem[], keys: string[]) => void;
  search: string;
  filter: (value: string) => void;
}) {
  const [checked, check] = useState<string[]>([]);
  const [limit, more] = useState(60);
  const [confirm, show] = useState(false);
  const rows = mergeRows(list, groups);
  const ready = rows.filter((row) => row.ready);
  const selected = rows.filter((row) => checked.includes(row.key));
  const all = ready.length > 0 && ready.every((row) => checked.includes(row.key));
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
    <View style={[r.pane, mobile ? [r.flex, r.stack] : [r.panel, { width: '30%', padding: 13 }]]}>
      <View style={r.inline}>
        <Text style={[r.heading, r.flex]}>{t('group.groups')}</Text>
        <Text style={r.note}>{rows.length}</Text>
        {mobile && <Action small icon="plus" label={t('group.new')} onPress={() => start()} />}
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
              check([]);
              more(60);
            }}
          />
        </View>
      </View>
      {!!ready.length && !all && (
        <View style={r.inline}>
          <Action
            small
            fill
            accent
            icon="checkbox-multiple-blank-outline"
            label={t('batch.select') + ' · ' + ready.length}
            disabled={busy}
            onPress={() => check(ready.map((x) => x.key))}
          />
        </View>
      )}
      {!!selected.length && (
        <View style={r.inline}>
          <Action small icon="close" iconOnly={!all} label={t('batch.clear')} onPress={() => check([])} />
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
        testID="payee-group-list"
        style={r.paneScroll}
        contentContainerStyle={{ gap: 10, paddingBottom: 18 }}
        keyboardShouldPersistTaps="handled"
      >
        {rows.slice(0, limit).map(({ key, draft: g, ready: eligible, count, members }, i) => {
          const name = g.name || t('group.new');
          const active = current === key;
          const marked = checked.includes(key);
          const manual = key.startsWith('draft:') || key.startsWith('entry:');
          const source = g.ai ? t('review.jev') : manual ? t('review.draft') : t('batch.manual');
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
                <View style={[r.inline, { paddingVertical: 3 }]}>
                  <Text style={r.eyebrow}>{eligible ? t('batch.ready') : t('batch.other')}</Text>
                  <View style={[r.flex, { height: 1, backgroundColor: colors.reviewLine }]} />
                </View>
              )}
              <View style={[r.inline, styles.row, marked && styles.marked, active && r.selected]}>
                <SelectionCheckbox
                  checked={marked}
                  marginRight={0}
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
                  <View style={[r.flex, { gap: 3 }]}>
                    <Text numberOfLines={2} style={r.bold}>
                      {name}
                    </Text>
                    {(eligible || g.ai || manual) && (
                      <View style={[r.inline, { gap: 4 }]}>
                        <Glyph name={g.ai ? 'creation' : 'pencil-outline'} size={14} color={colors.violetLight} />
                        <Text numberOfLines={1} style={[r.note, r.flex, { color: colors.violetLight }]}>
                          {source}
                        </Text>
                      </View>
                    )}
                  </View>
                  {g.confidence != null && <ConfidencePercent confidence={g.confidence} />}
                  <Text style={[r.note, { fontSize: 14, fontVariant: ['tabular-nums'] }]}>{count}</Text>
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
                      rules: draft.rules,
                      members,
                      include_categorized: false,
                    })),
                    selected.map((row) => row.key),
                  );
                  show(false);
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
