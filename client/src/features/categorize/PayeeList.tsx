import { useMemo, useRef, useState, type ComponentRef } from 'react';
import { View, Text, TextInput, Pressable, ScrollView, StyleSheet } from 'react-native';
import type { GroupClassification, MergeItem } from '@shared/contracts/categorize';
import { useEscapeToClose } from '@/ui/escapeToClose';
import { SelectionCheckbox } from '@/ui/SelectionCheckbox';
import { SelectionPill, SelectionPillButton, SelectionPillDivider } from '@/ui/SelectionPill';
import { noShiftTextSelect, useRowSelection } from '@/ui/useRowSelection';
import { Action, Glyph, r, Segments, Sheet } from '@/ui/ReviewControls';
import { colors } from '@/ui/theme';
import { ConfidencePercent, PayeeDot } from './CategorizeBits';
import { useMoneyFormat } from '@/ui/moneyFormat';
import { milliToCents } from '@/budget/data/mapping';
import {
  type Draft,
  type Queue,
  type PayeeRow,
  type PayeeFilter,
  type ClassificationEntry,
  isReviewDraft,
  isSelectablePayee,
  MAX_GROUP_PAYEES,
  payeeSelection,
  payeeSection,
  selectedClassifications,
} from './review.logic';
import { t } from './i18n';
import { ClassificationSheet } from './ClassificationSheet';
import { ConsolidationSheet } from './ConsolidationSheet';

function SelectAll({
  selection,
  total,
  busy,
  mobile,
  overLimit,
}: {
  selection: ReturnType<typeof useRowSelection>;
  total: number;
  busy: boolean;
  mobile: boolean;
  overLimit: boolean;
}) {
  if (!total) return null;
  const { allSelected, toggleAll, clear } = selection;
  const toggle = allSelected ? clear : toggleAll;
  const label = allSelected ? t('batch.clear') : t('select.all', { count: total });
  return (
    <View style={[r.inline, styles.selectAll]}>
      <SelectionCheckbox
        checked={allSelected}
        label={label}
        onToggle={toggle}
        disabled={busy && !allSelected}
        marginRight={0}
        emphasized
      />
      <Pressable accessibilityRole="button" accessibilityLabel={label} disabled={busy && !allSelected} onPress={toggle}>
        <Text style={r.bold}>{allSelected ? t('select.clear') : t('select.allShort')}</Text>
      </Pressable>
      {overLimit ? (
        <Text style={[r.note, r.flex]}>{t('batch.limit', { max: MAX_GROUP_PAYEES })}</Text>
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
  accept,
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
  accept: (items: GroupClassification[], revision: string, keys: string[]) => void;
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
    scopeKey: source + ':' + search,
    prune: true,
  });
  const reset = () => {
    selection.clear();
    more(60);
    scroll.current?.scrollTo({ y: 0, animated: false });
  };
  const [dialog, setDialog] = useState<
    'subset' | 'confirm' | { entries: ClassificationEntry[]; skipped: number } | null
  >(null);
  const labels = useMemo(() => new Map(categories.map((x) => [x.id, x.label])), [categories]);
  const ready = selectable.filter((row) => row.ready);
  const { selected, proposals, payees, mixed, combined } = useMemo(
    () => payeeSelection(selectable, selection.selectedIds),
    [selectable, selection.selectedIds],
  );
  const { entries, blocked } = useMemo(() => selectedClassifications(selected, labels, busy), [selected, labels, busy]);
  const reason = blocked && t(blocked);
  const overLimit = !mixed && payees.length > MAX_GROUP_PAYEES;
  const canSelectReady = proposals.length < ready.length && ready.length < selectable.length;
  const selectOnly = (subset: PayeeRow[]) => {
    selection.selectOnly(subset.map(({ key }) => key));
    setDialog(null);
  };
  useEscapeToClose(selection.clear, !hidden && !dialog && selected.length > 0);
  const action = () => {
    if (mixed) setDialog('subset');
    else if (proposals.length) setDialog('confirm');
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
      <SelectAll selection={selection} total={selectable.length} busy={busy} mobile={mobile} overLimit={overLimit} />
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
            ? t('review.jev')
            : manual
              ? t('review.draft')
              : g.source === 'jev'
                ? t('source.consolidatedJev')
                : g.source === 'user'
                  ? t('source.consolidatedUser')
                  : t('source.auto');
          const recommended = !g.chosen && g.category_confidence != null;
          const category = labels.get(g.chosen ?? g.category_id ?? '');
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
            onPress={() => setDialog({ entries, skipped: selected.length - entries.length })}
          />
          <SelectionPillButton
            icon="git-merge-outline"
            label={t('batch.merge')}
            accessibilityLabel={t('batch.group')}
            disabled={busy || (!proposals.length && !combined)}
            onPress={action}
          />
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
      {dialog && typeof dialog === 'object' && (
        <ClassificationSheet
          budgetId={budgetId}
          entries={dialog.entries}
          skipped={dialog.skipped}
          busy={busy}
          close={() => setDialog(null)}
          confirm={(revision) => {
            accept(
              dialog.entries.map((e) => e.item),
              revision,
              dialog.entries.map((e) => e.key),
            );
            setDialog(null);
          }}
        />
      )}
      {dialog === 'subset' && mixed && (
        <Sheet title={t('group.merge')} close={() => setDialog(null)}>
          <Text style={r.note}>{t('batch.mixed')}</Text>
          <Action label={t('batch.onlyProposals')} count={proposals.length} onPress={() => selectOnly(proposals)} />
          <Action label={t('batch.onlyPayees')} count={payees.length} onPress={() => selectOnly(payees)} />
        </Sheet>
      )}
      {dialog === 'confirm' && !!proposals.length && !mixed && (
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
          close={() => setDialog(null)}
          confirm={(items) => {
            merge(
              items,
              proposals.map((row) => row.key),
            );
            setDialog(null);
            selection.clear();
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
  selectAll: { paddingLeft: 9, gap: 6 },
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
