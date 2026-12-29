/**
 * One transfer matched by identity, or held because of the bank data (budget-ivus): the two rows, what the bank said about the other party field by field, what
 * approving changes, and the answers. With several possible other sides nothing is picked for the person. It offers no other
 * account and no created row: only two rows that exist are linked.
 */
import { useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';

import type { TransferSuggestion } from '@/budget/data/api';
import { useMoneyFormat } from '@/ui/moneyFormat';
import { Action, Glyph, r } from '@/ui/ReviewControls';
import { colors, radius } from '@/ui/theme';

import { t } from './i18n';
import { approveOneInput, dismissLeg, doubtLines, evidenceViews, lostCategoryLines, proposedCandidate, type IdentityPair } from './identity.logic';
import { LegBox, legStyles } from './LegBox';
import { ruleReason, spacingReason, type CandidateLeg } from './transfers.logic';
import type { TransfersState } from './useTransfers';

const LINE = {
  match: { icon: 'check-circle', color: colors.mint },
  not_sent: { icon: 'help-circle-outline', color: colors.muted },
  conflict: { icon: 'close-circle-outline', color: colors.redFg },
} as const;

function Evidence({ pair }: { pair: IdentityPair }) {
  const views = evidenceViews(pair);
  const { formatDateShort } = useMoneyFormat();
  const doubts = doubtLines(pair, formatDateShort);
  return (
    <View style={styles.evidence}>
      <Text style={styles.muted}>{spacingReason(pair.leg.date, pair.candidate.date)}</Text>
      {views.length === 0 && doubts.length === 0 ? <Text style={styles.muted}>{t('identity.amountOnly')}</Text> : null}
      {doubts.map((line) => (
        <Text key={line} style={styles.warn}>
          {line}
        </Text>
      ))}
      {views.map((view) => (
        <View key={view.key} style={styles.lines}>
          <Text style={styles.title}>{view.title}</Text>
          {view.lines.map((line) => (
            <View key={line.state} style={styles.line}>
              <Glyph name={LINE[line.state].icon} color={LINE[line.state].color} size={15} />
              <Text style={[styles.lineText, line.state !== 'match' && { color: colors.muted }]}>{line.text}</Text>
            </View>
          ))}
          {view.alsoFits ? <Text style={styles.warn}>{view.alsoFits}</Text> : null}
        </View>
      ))}
      {pair.candidate.rule ? <Text style={styles.warn}>{t('identity.unusual', { reason: ruleReason(pair.candidate.rule) })}</Text> : null}
    </View>
  );
}

export function IdentityCard({
  suggestion,
  categoryName,
  actions,
  openedId,
  busy = false,
  onDone,
}: {
  suggestion: TransferSuggestion;
  categoryName: (id: string) => string;
  actions: Pick<TransfersState, 'approveIdentity' | 'linkMany' | 'dismiss'>;
  /** The row the popover was opened from: "not a transfer" is about that one. */
  openedId?: string;
  /** A bulk approval is running. */
  busy?: boolean;
  onDone?: () => void;
}) {
  const [pick, setPick] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  const { leg } = suggestion;
  const rejected = dismissLeg(suggestion, openedId);
  const chosen = proposedCandidate(suggestion, pick);
  const choosing = suggestion.confidence !== 'sure';
  const locked = busy || working;

  const run = async (action: () => Promise<boolean>) => {
    setWorking(true);
    const ok = await action();
    setWorking(false);
    if (ok) onDone?.();
  };
  const approve = (candidate: CandidateLeg) => {
    const input = approveOneInput(suggestion, candidate);
    // A row only its amount and date suggest is an ordinary link: the server approves by identity only what identity names.
    return input
      ? actions.approveIdentity(input)
      : actions.linkMany([{ transaction_id: leg.transaction_id, counterpart_id: candidate.transaction_id }]);
  };

  const lost = chosen ? lostCategoryLines({ leg, candidate: chosen }, categoryName) : [];
  return (
    <View style={styles.card}>
      <View style={legStyles.pair}>
        <LegBox leg={leg} />
        <Text style={legStyles.arrow}>→</Text>
        {chosen ? (
          <LegBox leg={chosen} />
        ) : (
          <View style={[legStyles.box, legStyles.boxEmpty]}>
            <Text style={styles.muted}>{t('identity.pick', { count: suggestion.candidates.length })}</Text>
          </View>
        )}
      </View>
      {choosing ? (
        <View role="radiogroup" aria-label={t('identity.pick', { count: suggestion.candidates.length })} style={styles.choices}>
          {suggestion.candidates.map((candidate) => (
            <View key={candidate.transaction_id} style={styles.choice}>
              <LegBox leg={candidate} selected={pick === candidate.transaction_id} onPress={() => setPick(candidate.transaction_id)} />
              <Evidence pair={{ leg, candidate }} />
            </View>
          ))}
        </View>
      ) : chosen ? (
        <Evidence pair={{ leg, candidate: chosen }} />
      ) : null}
      {chosen ? (
        <View style={styles.effect}>
          <Text style={styles.lineText}>{lost.length > 0 ? t('identity.effect') : t('identity.effectNoCategory')}</Text>
          {lost.map((line) => (
            <Text key={line} style={styles.warn}>
              {line}
            </Text>
          ))}
        </View>
      ) : null}
      <View style={r.wrap}>
        <Action
          active
          small
          icon="check"
          label={t('identity.approve')}
          disabled={locked || !chosen}
          onPress={() => chosen && void run(() => approve(chosen))}
        />
        <Action
          small
          icon="close"
          label={t('identity.notTransfer', { account: rejected.account_name })}
          disabled={locked}
          onPress={() => void run(() => actions.dismiss([rejected.transaction_id]))}
        />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  card: { gap: 10, padding: 12, borderRadius: radius.sm, borderWidth: 1, borderColor: colors.border2, backgroundColor: colors.card2 },
  choices: { gap: 10 },
  choice: { gap: 6 },
  evidence: { gap: 6, paddingHorizontal: 2 },
  lines: { gap: 4 },
  line: { flexDirection: 'row', alignItems: 'flex-start', gap: 6 },
  title: { color: colors.muted, fontSize: 12 },
  lineText: { color: colors.text, fontSize: 13, flexShrink: 1 },
  muted: { color: colors.muted, fontSize: 12 },
  warn: { color: colors.yellowPillFg, fontSize: 12 },
  effect: { gap: 2, borderTopWidth: 1, borderTopColor: colors.border2, paddingTop: 8 },
});
