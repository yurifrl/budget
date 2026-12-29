/**
 * Transfers matched by identity (budget-ivus), strongest kind first, on the Transfers page and above the register's review
 * list. Each kind says what it rests on and has its own "approve all", also by destination account; a suggestion with a
 * choice left is only approved on its card.
 */
import { useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';

import type { TransferSuggestion } from '@/budget/data/api';
import { Action, Glyph, r } from '@/ui/ReviewControls';
import { colors, radius } from '@/ui/theme';

import { ApproveAllSheet } from './ApproveAllSheet';
import { t } from './i18n';
import { accountsLeftOpen, approveAllLabel, identityGroups, kindNote, kindTitle, type IdentityGroup, type IdentityPair } from './identity.logic';
import { IdentityCard } from './IdentityCard';
import { useCategoryName } from './useCategoryName';
import type { TransfersState } from './useTransfers';

/** Cards shown before "Show the other N". */
const SHOWN = 5;

type Actions = Pick<TransfersState, 'approveIdentity' | 'linkMany' | 'dismiss'>;

export function IdentitySection({ suggestions, actions }: { suggestions: readonly TransferSuggestion[]; actions: Actions }) {
  const categoryName = useCategoryName();
  const groups = identityGroups(suggestions);
  if (groups.length === 0) return null;
  return (
    <View style={styles.wrap}>
      <View style={r.inline}>
        <Glyph name="bank-check" color={colors.violetLight} size={28} />
        <View style={r.flex}>
          <Text style={r.sub}>{t('identity.heading')}</Text>
          <Text style={r.note}>{t('identity.lead')}</Text>
        </View>
      </View>
      {groups.map((group) => (
        <KindGroup key={group.kind} group={group} categoryName={categoryName} actions={actions} />
      ))}
    </View>
  );
}

function KindGroup({ group, categoryName, actions }: { group: IdentityGroup; categoryName: (id: string) => string; actions: Actions }) {
  const [all, setAll] = useState(false);
  const [asked, setAsked] = useState<{ pairs: IdentityPair[]; accountId?: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const { kind, suggestions, sure, destinations } = group;
  const shown = all ? suggestions : suggestions.slice(0, SHOWN);
  const toChoose = suggestions.length - sure.length;

  const confirm = async () => {
    if (!asked) return;
    setBusy(true);
    await actions.approveIdentity(asked.pairs, kind, asked.accountId);
    setBusy(false);
    setAsked(null);
  };

  return (
    <View style={styles.group}>
      <Text style={r.sub}>{kindTitle(kind)}</Text>
      <Text style={r.note}>{kindNote(kind)}</Text>
      {sure.length > 0 ? (
        <View style={r.wrap}>
          <Action active icon="check-all" label={approveAllLabel(kind, sure.length)} disabled={busy} onPress={() => setAsked({ pairs: sure })} />
          {destinations.map((d) => (
            <Action
              key={d.accountId}
              accent
              small
              label={t('identity.approveTo', { count: d.pairs.length, account: d.accountName })}
              disabled={busy}
              onPress={() => setAsked({ pairs: d.pairs, accountId: d.accountId })}
            />
          ))}
        </View>
      ) : null}
      {toChoose > 0 ? <Text style={styles.choose}>{t('identity.toChoose', { count: toChoose })}</Text> : null}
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
      {asked ? (
        <ApproveAllSheet
          kind={kind}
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

const styles = StyleSheet.create({
  wrap: { gap: 12 },
  group: { gap: 10, padding: 15, borderRadius: radius.card10, borderWidth: 1, borderColor: colors.reviewLine, backgroundColor: colors.review },
  choose: { color: colors.yellowPillFg, fontSize: 12 },
});
