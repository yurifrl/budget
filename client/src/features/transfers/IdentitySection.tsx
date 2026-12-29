/**
 * Transfers matched by identity (budget-ivus), strongest kind first, on the Transfers page and above the register's review
 * list. Each kind says what it rests on and has its own "approve all", also by destination account; a suggestion with a
 * choice left is only approved on its card. Pairs the app holds without a kind come last, with no "approve all".
 */
import { useEffect, useState } from 'react';
import { StyleSheet, Text, View, type StyleProp, type ViewStyle } from 'react-native';

import type { TransferSuggestion } from '@/budget/data/api';
import { Action, Glyph, r } from '@/ui/ReviewControls';
import { colors, radius } from '@/ui/theme';

import { ApproveAllSheet } from './ApproveAllSheet';
import { t } from './i18n';
import {
  accountsLeftOpen,
  approveAllLabel,
  approveInput,
  approveToLabel,
  bulkPairs,
  identityGroups,
  kindNote,
  kindTitle,
  stillOffered,
  type IdentityGroup,
  type IdentityKind,
  type IdentityPair,
} from './identity.logic';
import { IdentityCard } from './IdentityCard';
import { useCategoryName } from './useCategoryName';
import type { TransfersState } from './useTransfers';

/** Cards shown before "Show the other N". */
const SHOWN = 5;

type Actions = Pick<TransfersState, 'approveIdentity' | 'linkMany' | 'dismiss' | 'showToast'>;

interface Asked {
  kind: IdentityKind;
  pairs: IdentityPair[];
}

/** Keep it mounted when the list is empty: it also closes a confirmation whose pairs are gone. */
export function IdentitySection({
  suggestions,
  actions,
  style,
}: {
  suggestions: readonly TransferSuggestion[];
  actions: Actions;
  style?: StyleProp<ViewStyle>;
}) {
  const categoryName = useCategoryName();
  const groups = identityGroups(suggestions);
  const [asked, setAsked] = useState<Asked | null>(null);
  const [busy, setBusy] = useState(false);
  const { showToast } = actions;

  const outdated = asked !== null && !busy && !stillOffered(suggestions, asked.pairs, asked.kind);
  useEffect(() => {
    if (!outdated) return;
    setAsked(null);
    showToast({ text: t('toast.listChanged'), failed: true });
  }, [outdated, showToast]);

  const confirm = async () => {
    if (!asked) return;
    setBusy(true);
    await actions.approveIdentity(approveInput(asked.pairs, asked.kind));
    setBusy(false);
    setAsked(null);
  };

  if (groups.length === 0) return null;
  return (
    <View style={[styles.wrap, style]}>
      {groups.some((group) => group.kind !== 'held') ? (
        <View style={r.inline}>
          <Glyph name="bank-check" color={colors.violetLight} size={28} />
          <View style={r.flex}>
            <Text style={r.sub}>{t('identity.heading')}</Text>
            <Text style={r.note}>{t('identity.lead')}</Text>
          </View>
        </View>
      ) : null}
      {groups.map((group) => (
        <KindGroup key={group.kind} group={group} categoryName={categoryName} actions={actions} busy={busy} onAsk={(kind, pairs) => setAsked({ kind, pairs })} />
      ))}
      {asked ? (
        <ApproveAllSheet
          kind={asked.kind}
          pairs={asked.pairs}
          categoryName={categoryName}
          busy={busy}
          onClose={() => setAsked(null)}
          onConfirm={() => void confirm()}
        />
      ) : null}
    </View>
  );
}

function KindGroup({
  group,
  categoryName,
  actions,
  busy,
  onAsk,
}: {
  group: IdentityGroup;
  categoryName: (id: string) => string;
  actions: Actions;
  busy: boolean;
  onAsk: (kind: IdentityKind, pairs: IdentityPair[]) => void;
}) {
  const [all, setAll] = useState(false);
  const { kind, suggestions, sure, destinations } = group;
  const shown = all ? suggestions : suggestions.slice(0, SHOWN);
  const toChoose = suggestions.length - sure.length;

  return (
    <View style={styles.group}>
      <Text style={r.sub}>{kindTitle(kind)}</Text>
      <Text style={r.note}>{kindNote(kind)}</Text>
      {kind !== 'held' && sure.length > 0 ? (
        <View style={r.wrap}>
          <Action
            // The weakest kind asks to be read one by one, so its bulk button is not the main one.
            active={kind !== 'partial'}
            icon="check-all"
            label={approveAllLabel(kind, bulkPairs(sure).length, sure.length)}
            disabled={busy}
            onPress={() => onAsk(kind, bulkPairs(sure))}
          />
          {destinations.map((d) => (
            <Action
              key={d.accountId}
              accent
              small
              label={approveToLabel(d.accountName, bulkPairs(d.pairs).length, d.pairs.length)}
              disabled={busy}
              onPress={() => onAsk(kind, bulkPairs(d.pairs))}
            />
          ))}
        </View>
      ) : null}
      {kind !== 'held' && toChoose > 0 ? <Text style={styles.choose}>{t('identity.toChoose', { count: toChoose })}</Text> : null}
      {accountsLeftOpen(suggestions) ? <Text style={r.note}>{t('identity.fillDetails')}</Text> : null}
      {shown.map((s) => (
        <IdentityCard key={s.id} suggestion={s} categoryName={categoryName} actions={actions} busy={busy} />
      ))}
      {suggestions.length > SHOWN ? (
        <View style={r.wrap}>
          <Action
            accent
            small
            icon={all ? 'chevron-up' : 'chevron-down'}
            label={all ? t('identity.showFewer') : t('identity.showMore', { count: suggestions.length - SHOWN })}
            onPress={() => setAll(!all)}
          />
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { gap: 12 },
  group: { gap: 10, padding: 15, borderRadius: radius.card10, borderWidth: 1, borderColor: colors.reviewLine, backgroundColor: colors.review },
  choose: { color: colors.yellowPillFg, fontSize: 12 },
});
