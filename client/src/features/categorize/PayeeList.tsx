import { useMemo, useRef, useState, type ComponentRef } from 'react';
import { View, Text, TextInput, Pressable, ScrollView, StyleSheet } from 'react-native';
import type { GroupClassification, MergeItem } from '@shared/contracts/categorize';
import { useGetPayeesWithTransfersQuery } from '@/budget/data/api';
import { useEscapeToClose } from '@/ui/escapeToClose';
import { SelectionCheckbox } from '@/ui/SelectionCheckbox';
import { SelectionPill, SelectionPillButton, SelectionPillDivider } from '@/ui/SelectionPill';
import { noShiftTextSelect, useRowSelection } from '@/ui/useRowSelection';
import { Action, Glyph, r } from '@/ui/ReviewControls';
import { colors } from '@/ui/theme';
import { ConfidencePercent, PayeeDot } from './CategorizeBits';
import { useMoneyFormat } from '@/ui/moneyFormat';
import { milliToCents } from '@/budget/data/mapping';
import {
  type Draft,
  type Queue,
  type PayeeRow,
  type ClassificationEntry,
  chooseCategory,
  classificationItems,
  isReviewDraft,
  isSelectablePayee,
  payeeSelection,
  payeeSection,
  selectedClassifications,
} from './review.logic';
import { t } from './i18n';
import { ClassificationSheet } from './ClassificationSheet';
import { createPlan, savedPayees } from './create.logic';
import { CreatePayeesSheet } from './CreatePayeesSheet';
import { FilterBar } from './FilterBar';
import type { FilterState } from './filters.logic';
import { SelectionHead } from './SelectionHead';

export function PayeeList({
  budgetId,
  hidden,
  mobile,
  busy,
  loading,
  rows,
  categories,
  filters,
  setFilters,
  limit,
  more,
  current,
  choose,
  start,
  suggest,
  merge,
  failure,
  accept,
  setCategory,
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
  filters: FilterState;
  setFilters: (v: FilterState) => void;
  limit: number;
  more: (n: number) => void;
  current?: string;
  choose: (key: string) => void;
  /** Open a new draft, in place of the cards whose keys it joins. */
  start: (d?: Draft, replaces?: string[]) => void;
  suggest: (names: string[]) => void;
  /** `done` only runs once the payees are saved. */
  merge: (items: MergeItem[], keys: string[], done: () => void) => void;
  /** Why the last request failed. */
  failure?: string;
  accept: (items: GroupClassification[], revision: string, keys: string[]) => void;
  /** Keep a category picked by hand on the card, as the editor does. */
  setCategory: (key: string, category: string) => void;
  search: string;
  filter: (value: string) => void;
}) {
  const scroll = useRef<ComponentRef<typeof ScrollView>>(null);
  const [barInset, setBarInset] = useState(0);
  const { formatMoney, formatDateShort } = useMoneyFormat();
  // The render limit only controls how many cards are mounted.
  const selectable = useMemo(() => rows.filter(isSelectablePayee), [rows]);
  const selection = useRowSelection({
    rows: useMemo(() => selectable.map(({ key }) => ({ id: key })), [selectable]),
    scopeKey: JSON.stringify([filters, search]),
    prune: true,
  });
  const reset = () => {
    selection.clear();
    more(60);
    scroll.current?.scrollTo({ y: 0, animated: false });
  };
  const [dialog, setDialog] = useState<
    { entries: ClassificationEntry[]; selected: number } | null
  >(null);
  // Fixed when the sheet opens: a refresh of the queue must not change what is being confirmed.
  const [creation, setCreation] = useState<(ReturnType<typeof createPlan> & { sent?: boolean }) | null>(null);
  const { data: allPayees } = useGetPayeesWithTransfersQuery({ budgetId });
  const labels = useMemo(() => new Map(categories.map((x) => [x.id, x.label])), [categories]);
  const ready = selectable.filter((row) => row.ready);
  const { selected, creatable, combined, overLimit } = useMemo(
    () => payeeSelection(selectable, selection.selectedIds),
    [selectable, selection.selectedIds],
  );
  const { entries, blocked } = useMemo(() => selectedClassifications(selected, labels, busy), [selected, labels, busy]);
  const reason = blocked && t(blocked);
  const canSelectReady = ready.length < selectable.length && ready.some(({ key }) => !selection.selectedIds.has(key));
  const selectOnly = (subset: PayeeRow[]) => selection.selectOnly(subset.map(({ key }) => key));
  useEscapeToClose(selection.clear, !hidden && !dialog && !creation && selected.length > 0);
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
      <FilterBar
        filters={filters}
        change={(next) => {
          setFilters(next);
          reset();
        }}
      />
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
      <SelectionHead
        selection={selection}
        selectable={selectable}
        pick={selectOnly}
        busy={busy}
        mobile={mobile}
        overLimit={overLimit}
      />
      <ScrollView
        ref={scroll}
        testID="payee-group-list"
        style={r.paneScroll}
        contentContainerStyle={{ gap: 10, paddingBottom: 18 + (selected.length ? barInset : 0) }}
        keyboardShouldPersistTaps="handled"
      >
        {rows.slice(0, limit).map((row, i) => {
          const { key, draft: g, ready: eligible, count, pending, members, amount, lastDate } = row;
          const section = payeeSection(row);
          const auto = section === 'auto';
          const name = g.name || t('group.new');
          const active = current === key;
          const selectableRow = isSelectablePayee(row);
          const disabled = busy || !selectableRow;
          const marked = selectableRow && selection.selectedIds.has(key);
          const manual = isReviewDraft(key);
          const source = g.ai
            ? t('source.mergeJev')
            : manual
              ? t('review.draft')
              : g.source === 'jev'
                ? t('source.createdJev')
                : g.source === 'user'
                  ? t('source.createdUser')
                  : t('source.auto');
          const recommended = !g.chosen && g.category_confidence != null;
          const category = row.category;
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
                        numberOfLines={2}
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
      {!!selected.length && (
        <SelectionPill
          count={t('select.count', { count: selected.length })}
          onClose={selection.clear}
          closeLabel={t('select.clearA11y')}
          onInsetChange={setBarInset}
        >
          <SelectionPillDivider />
          <SelectionPillButton
            icon={reason ? 'lock-closed-outline' : 'checkmark-circle-outline'}
            label={t('batch.accept')}
            disabledReason={reason}
            onPress={() => setDialog({ entries, selected: selected.length })}
          />
          <SelectionPillButton
            icon="add"
            label={t('batch.create')}
            accessibilityLabel={t('batch.createSelected')}
            disabled={busy || !creatable.length || !allPayees}
            onPress={() => setCreation(createPlan(selected, savedPayees(allPayees)))}
          />
          {selected.length > 1 && (
            <SelectionPillButton
              icon="git-merge-outline"
              label={t('batch.merge')}
              accessibilityLabel={t('batch.mergeSelected')}
              disabled={busy || !combined}
              onPress={() => {
                start(
                  combined,
                  selected.map(({ key }) => key),
                );
                selection.clear();
              }}
            />
          )}
          {combined?.members && (
            <SelectionPillButton
              icon="sparkles"
              label={t('group.ask')}
              disabled={busy}
              onPress={() => {
                suggest(combined.members!);
                selection.clear();
              }}
            />
          )}
          {reason && (
            <View style={[r.inline, styles.explanation]}>
              <Glyph name="information-outline" size={16} color={colors.white} />
              <Text style={styles.explanationText} accessibilityLiveRegion="polite">
                {reason}
              </Text>
            </View>
          )}
        </SelectionPill>
      )}
      {dialog && (
        <ClassificationSheet
          budgetId={budgetId}
          entries={dialog.entries}
          labels={labels}
          selected={dialog.selected}
          busy={busy}
          choose={(key, category) => {
            setDialog({ ...dialog, entries: chooseCategory(dialog.entries, key, category) });
            setCategory(key, category);
          }}
          close={() => setDialog(null)}
          confirm={(revision) => {
            accept(
              classificationItems(dialog.entries),
              revision,
              dialog.entries.filter((e) => e.item.category_id).map((e) => e.key),
            );
            setDialog(null);
          }}
        />
      )}
      {creation && (
        <CreatePayeesSheet
          budgetId={budgetId}
          categories={categories}
          busy={busy}
          entries={creation.entries}
          leftOut={creation.leftOut}
          error={creation.sent ? failure : undefined}
          close={() => setCreation(null)}
          confirm={(items) => {
            setCreation({ ...creation, sent: true });
            merge(
              items,
              creation.entries.flatMap(({ key }) => key ?? []),
              () => {
                setCreation(null);
                selection.clear();
              },
            );
          }}
        />
      )}
    </View>
  );
}
const styles = StyleSheet.create({
  explanation: {
    width: '100%',
    gap: 7,
    marginTop: 4,
    borderTopWidth: 1,
    borderColor: 'rgba(255,255,255,0.25)',
    paddingTop: 8,
    paddingHorizontal: 4,
    paddingBottom: 2,
  },
  explanationText: { flex: 1, fontSize: 13, lineHeight: 18, color: colors.white },
  row: {
    backgroundColor: colors.card2,
    borderWidth: 1,
    borderColor: colors.border2,
    borderRadius: 10,
    paddingLeft: 8,
    paddingRight: 13,
    gap: 6,
  },
  marked: { backgroundColor: colors.indigoSoft, borderColor: colors.violetLine },
});
