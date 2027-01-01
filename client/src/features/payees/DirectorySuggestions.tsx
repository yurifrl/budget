import { useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { ConfidencePercent, CreatePayeesSheet, PayeeDot } from '@/features/categorize';
import { Action, Glyph, r } from '@/ui/ReviewControls';
import { SelectionCheckbox } from '@/ui/SelectionCheckbox';
import { colors } from '@/ui/theme';
import { useRowSelection } from '@/ui/useRowSelection';
import { t } from './i18n';
import { styles } from './styles';
import type { Proposal } from './directory.logic';
import type { PayeeAdmin } from './usePayeeAdmin';

export function DirectorySuggestions({ admin, limit }: { admin: PayeeAdmin; limit: number }) {
  const { groups, review, budgetId } = admin;
  const ready = groups.proposals.filter((p) => p.ready);
  const selection = useRowSelection({
    rows: ready.map(({ name }) => ({ id: name })),
    scopeKey: budgetId + admin.search,
    prune: true,
  });
  const [confirm, setConfirm] = useState<Proposal[]>([]);
  const checked = ready.filter((p) => selection.selectedIds.has(p.name));
  return (
    <>
      <View style={r.inline}>
        {checked.length ? (
          <>
            <Action icon="close" small iconOnly label={t('select.clear')} onPress={selection.clear} />
            <Action
              icon="call-merge"
              fill
              active
              small
              label={t('merge.confirm') + ' · ' + checked.length}
              disabled={review.busy}
              onPress={() => setConfirm(checked)}
            />
          </>
        ) : (
          <Action
            icon="checkbox-multiple-blank-outline"
            accent
            small
            fill
            label={t('directory.selectReady') + ' · ' + ready.length}
            disabled={review.busy || !ready.length}
            onPress={selection.toggleAll}
          />
        )}
      </View>
      {groups.proposals.slice(0, limit).map((proposal) => {
        const { name, members, confidence, count } = proposal;
        return (
          <View key={name} style={[styles.listRow, selection.selectedIds.has(name) && r.selected]}>
            <SelectionCheckbox
              emphasized
              marginRight={0}
              checked={selection.selectedIds.has(name)}
              label={t('select.row', { payee: name })}
              onToggle={() => selection.toggleRow(name)}
              disabled={review.busy || !proposal.ready}
            />
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t('directory.suggestion') + ' · ' + name}
              style={[r.inline, r.flex]}
              onPress={() => setConfirm([proposal])}
            >
              <PayeeDot name={name} />
              <View style={[r.flex, { gap: 3 }]}>
                <Text style={r.bold} numberOfLines={2}>
                  {name}
                </Text>
                <View style={[r.inline, { gap: 4 }]}>
                  <Glyph name="creation" size={14} color={colors.violetLight} />
                  <Text style={[r.note, { color: colors.violetLight }]}>{t('directory.suggestion')}</Text>
                </View>
                <Text style={r.note} numberOfLines={2}>
                  {members.map((m) => m.name).join(' · ')}
                </Text>
                {!proposal.ready && <Text style={[r.note, { color: colors.yellow }]}>{t('directory.conflict')}</Text>}
              </View>
              <View style={{ alignItems: 'flex-end', gap: 4 }}>
                <Text style={styles.listCount}>{count}</Text>
                {confidence != null && <ConfidencePercent confidence={confidence} />}
              </View>
            </Pressable>
            <Action
              icon="close"
              small
              iconOnly
              label={t('directory.separate') + ' · ' + name}
              onPress={() => review.dismiss(name)}
            />
          </View>
        );
      })}
      {!!confirm.length && (
        <CreatePayeesSheet
          merging
          budgetId={budgetId}
          categories={review.categories}
          entries={confirm.map((p) => ({
            count: p.count,
            confidence: p.confidence,
            item: {
              source: 'jev',
              name: p.name,
              members: p.members.map((member) => member.name),
              rules: p.rules,
              payee_names: p.payee_names,
              include_categorized: true,
            },
          }))}
          busy={review.busy}
          close={() => setConfirm([])}
          confirm={(items) => {
            setConfirm([]);
            selection.clear();
            admin.consolidateProposals(items);
          }}
        />
      )}
    </>
  );
}
