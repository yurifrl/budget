import { useEffect, useRef, useState, type ComponentRef } from 'react';
import { Platform, Pressable, ScrollView, Text, TextInput, View } from 'react-native';

import { tCommon } from '@shared/i18n/common';

import type { PayeeAdminRow } from '@/budget/data/rows';
import { useBudgetShell } from '@/shell/context';
import { PayeeDot } from '@/features/categorize';
import { Action, Glyph, Segments, r } from '@/ui/ReviewControls';
import { DirectorySuggestions } from './DirectorySuggestions';
import { SelectionCheckbox } from '@/ui/SelectionCheckbox';
import { SelectableRow } from '@/ui/SelectableRow';
import { colors } from '@/ui/theme';
import { t } from './i18n';
import { MergeHistory } from './MergeHistory';
import { transferPayeeLabel } from './renameRules.logic';
import { styles } from './styles';
import type { PayeeAdmin } from './usePayeeAdmin';
import { displaySystemName } from '@/domain/systemNames';

function GroupHeader({ title, open, onToggle }: { title: string; open: boolean; onToggle: () => void }) {
  return (
    <Pressable
      onPress={onToggle}
      accessibilityRole="button"
      accessibilityLabel={t('list.groupToggle', { group: title })}
      accessibilityState={{ expanded: open }}
      style={styles.groupHeader}
    >
      <Text style={styles.groupChevron}>{open ? '▾' : '▸'}</Text>
      <Text style={styles.groupTitle}>{title}</Text>
    </Pressable>
  );
}

function PayeeRow({
  payee,
  label,
  hint,
  active,
  onPress,
}: {
  payee: PayeeAdminRow;
  label: string;
  /** Small tag after the name ("Closed"). */
  hint?: string;
  active: boolean;
  onPress: () => void;
}) {
  return (
    <Pressable
      onPress={onPress}
      style={({ pressed }) => [
        styles.listRow,
        active && styles.listRowActive,
        pressed && { backgroundColor: colors.hover },
      ]}
    >
      <Text style={[styles.listName, payee.hidden && styles.listNameHidden]} numberOfLines={1}>
        {label}
      </Text>
      {hint ? <Text style={styles.listHint}>{hint}</Text> : null}
      <Text style={styles.listCount}>{payee.transaction_count}</Text>
    </Pressable>
  );
}

export function PayeeListPane({ admin, fill }: { admin: PayeeAdmin; fill: boolean }) {
  const {
    newName,
    setNewName,
    addNewPayee,
    busy,
    groups,
    closedIds,
    search,
    setSearch,
    select,
    selectedId,
    selection,
    review,
  } = admin;
  const shell = useBudgetShell();
  const [adding, setAdding] = useState(false);
  const [payeesOpen, setPayeesOpen] = useState(true);
  const [transfersOpen, setTransfersOpen] = useState(false);
  const [suggestionsOpen, setSuggestionsOpen] = useState(true);
  const [limit, setLimit] = useState(60);
  const scroll = useRef<ComponentRef<typeof ScrollView>>(null);
  useEffect(() => {
    scroll.current?.scrollTo({ y: 0, animated: false });
    setLimit(60);
    setPayeesOpen(true);
    setSuggestionsOpen(true);
  }, [review.filter, search]);
  const searching = search.trim() !== '';
  const showPayees = payeesOpen || searching;
  const showTransfers = transfersOpen || searching;
  const none = !groups.payees.length && !groups.transfers.length && !groups.proposals.length;
  return (
    <View style={[r.pane, fill ? [r.flex, r.stack] : [r.panel, styles.listPane]]}>
      <Segments
        fit
        value={review.filter}
        pick={admin.changeFilter}
        choices={[
          ['review', t('directory.review')],
          ['raw', t('directory.raw')],
          ['consolidated', t('directory.consolidated')],
          ['all', t('directory.all')],
        ]}
      />
      {review.filter === 'review' && <Text style={r.note}>{t('directory.help')}</Text>}
      <View style={r.inline}>
        <View style={[r.inline, r.field, r.flex]}>
          <Glyph name="magnify" />
          <TextInput
            value={search}
            onChangeText={setSearch}
            placeholder={t('screen.search')}
            accessibilityLabel={t('screen.search')}
            placeholderTextColor={colors.muted}
            style={styles.searchInput}
          />
        </View>
        <Action
          icon={adding ? 'close' : 'plus'}
          iconOnly
          label={adding ? tCommon('cancel') : t('list.addLabel')}
          onPress={() => setAdding(!adding)}
        />
      </View>
      {adding && (
        <View style={styles.addRow}>
          <TextInput
            autoFocus
            value={newName}
            onChangeText={setNewName}
            onSubmitEditing={addNewPayee}
            placeholder={t('list.addPlaceholder')}
            placeholderTextColor={colors.faint}
            style={styles.addInput}
            accessibilityLabel={t('list.newNameLabel')}
          />
          <Action
            icon="plus"
            small
            accent
            label={t('list.addLabel')}
            disabled={!newName.trim()}
            onPress={() => void addNewPayee()}
          />
        </View>
      )}
      <ScrollView
        ref={scroll}
        testID="payee-directory-list"
        style={[r.line, r.paneScroll, { paddingTop: 0 }]}
        contentContainerStyle={[
          styles.listContent,
          fill && styles.phoneBottom,
          !!admin.selectedCount && { paddingBottom: 155 },
        ]}
        keyboardShouldPersistTaps="handled"
      >
        {busy ? (
          <Text style={styles.empty}>{tCommon('loading')}</Text>
        ) : none ? (
          <Text style={styles.empty}>
            {searching ? t('list.noMatch', { query: search.trim() }) : t('directory.empty')}
          </Text>
        ) : (
          <>
            {!!groups.proposals.length && (
              <>
                <GroupHeader
                  title={t('directory.suggestions') + ' · ' + groups.proposals.length}
                  open={suggestionsOpen}
                  onToggle={() => setSuggestionsOpen(!suggestionsOpen)}
                />
                {suggestionsOpen && <DirectorySuggestions admin={admin} limit={limit} />}
              </>
            )}
            {!!groups.payees.length && (
              <>
                <GroupHeader
                  title={t('list.groupPayees') + ' · ' + groups.payees.length}
                  open={showPayees}
                  onToggle={() => setPayeesOpen(!payeesOpen)}
                />
                {showPayees && (
                  <View style={styles.selectHead}>
                    <SelectionCheckbox
                      emphasized
                      checked={selection.allSelected}
                      onToggle={selection.toggleAll}
                      label={t('select.all', { count: groups.payees.length })}
                      marginRight={0}
                    />
                    <Pressable onPress={selection.toggleAll} accessibilityRole="button">
                      <Text style={styles.selectHeadLabel}>
                        {selection.allSelected ? t('select.clear') : t('select.allShort')}
                      </Text>
                    </Pressable>
                    {Platform.OS === 'web' && shell.isDesktop && (
                      <Text style={styles.selectHeadHint}>{t('select.hint')}</Text>
                    )}
                  </View>
                )}
                {showPayees &&
                  groups.payees.slice(0, limit).map((p) => {
                    const label = displaySystemName(p.name);
                    const pending = groups.pending.get(p.id) ?? 0;
                    const confirmed = p.consolidated_source;
                    const status =
                      confirmed === 'jev'
                        ? t('directory.byJev')
                        : confirmed
                          ? t('directory.byUser')
                          : t('directory.raw');
                    return (
                      <SelectableRow
                        key={p.id}
                        id={p.id}
                        emphasized
                        selection={selection}
                        checkboxLabel={t('select.row', { payee: label })}
                        style={[styles.listRow, p.id === selectedId && r.selected]}
                        onPress={() => select(p)}
                      >
                        <PayeeDot name={label} />
                        <View style={[r.flex, { gap: 3 }]}>
                          <Text style={[r.bold, p.hidden && styles.listNameHidden]} numberOfLines={2}>
                            {label}
                          </Text>
                          <Text style={r.note}>
                            <Text style={confirmed && { color: colors.violetLight }}>{status}</Text>
                            {pending
                              ? ' · ' + t('directory.pending', { count: pending })
                              : p.transaction_count
                                ? ' · ' + t('directory.categorized')
                                : ''}
                          </Text>
                        </View>
                        <Text style={styles.listCount}>{p.transaction_count}</Text>
                      </SelectableRow>
                    );
                  })}
              </>
            )}
            {Math.max(groups.payees.length, groups.proposals.length) > limit && (
              <Action label={t('directory.more')} onPress={() => setLimit(limit + 60)} />
            )}
            {groups.transfers.length > 0 ? (
              <>
                <GroupHeader
                  title={t('list.groupTransfers', { count: groups.transfers.length })}
                  open={showTransfers}
                  onToggle={() => setTransfersOpen(!transfersOpen)}
                />
                {showTransfers
                  ? groups.transfers.map((p) => (
                      <PayeeRow
                        key={p.id}
                        payee={p}
                        label={transferPayeeLabel(p)}
                        hint={
                          p.transfer_account_id && closedIds.has(p.transfer_account_id) ? t('list.closed') : undefined
                        }
                        active={p.id === selectedId}
                        onPress={() => select(p)}
                      />
                    ))
                  : null}
              </>
            ) : null}
          </>
        )}
        <MergeHistory
          merges={admin.mergeHistory}
          loading={admin.mergeHistoryLoading}
          error={admin.mergeHistoryError}
          undoing={admin.mergeUndo.undoing || review.busy || review.undoing}
          onUndo={admin.undoFromHistory}
        />
      </ScrollView>
    </View>
  );
}
