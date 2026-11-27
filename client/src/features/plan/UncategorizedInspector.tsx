/**
 * The Uncategorized Transactions row's detail (budget-vzyx, YNAB parity §3):
 * how many transactions this month's uncategorized money is, what it is made of
 * — the cash side, the card side and the per-card split when more than one card
 * is involved — and the one sentence the engine's policy earned for it.
 *
 * Every number comes from `uncategorizedFacts`, which reads the engine's month;
 * nothing is re-derived here, so the count can never drift from the amount. The
 * same content is the plan's side panel on desktop and the detail sheet on a
 * phone, exactly as the category inspector is.
 */
import { Pressable, ScrollView, Text, View } from 'react-native';

import type { Budget, Cents } from '@/domain/types';
import type { UncategorizedConsequence, UncategorizedFacts } from '@/domain/uncategorized';
import { colors } from '@/ui/theme';
import { GhostButton, OverlaySheet } from '@/ui/bits';
import { useMoneyFormat } from '@/ui/moneyFormat';
import { t } from './i18n';
import { styles } from './styles';

/** One labelled amount of the breakdown. */
interface PartRow {
  label: string;
  cents: Cents;
}

/** The month's uncategorized money, split into what a person can name. */
function breakdownParts(facts: UncategorizedFacts, accountName: Map<string, string>): PartRow[] {
  const parts: PartRow[] = [];
  if (facts.cash > 0) parts.push({ label: t('uncategorized.cash'), cents: facts.cash });
  if (facts.card <= 0) return parts;
  // One card is named by the row's own label; several are named one by one so
  // the split reads without a second screen.
  if (facts.cards.length < 2) {
    parts.push({ label: t('uncategorized.card'), cents: facts.card });
    return parts;
  }
  for (const c of facts.cards) {
    parts.push({ label: accountName.get(c.accountId) ?? t('uncategorized.card'), cents: c.spend });
  }
  return parts;
}

/** The one policy sentence, plus the card line when the row has a card side beside cash. */
function Consequence({ facts }: { facts: UncategorizedFacts }) {
  return (
    <>
      <Text style={[styles.detailHelp, { marginTop: 8 }]}>{consequenceText(facts.consequence)}</Text>
      {facts.cardPart === 'swept' ? (
        <Text style={[styles.detailHelp, { marginTop: 4 }]}>{t('uncategorized.cardPartSwept')}</Text>
      ) : null}
      {facts.cardPart === 'paid' ? (
        <Text style={[styles.detailHelp, { marginTop: 4 }]}>{t('uncategorized.cardPartPaid')}</Text>
      ) : null}
    </>
  );
}

function consequenceText(c: UncategorizedConsequence): string {
  if (c === 'swept') return t('uncategorized.swept');
  if (c === 'chargedNow') return t('uncategorized.charged');
  return t('uncategorized.owedNothing');
}

export function UncategorizedInspector({
  facts,
  budget,
  overlay,
  onClose,
  onOpenCategorize,
}: {
  facts: UncategorizedFacts;
  budget: Budget;
  /** Phone/tablet: the same content as a sheet instead of the side panel. */
  overlay: boolean;
  onClose: () => void;
  onOpenCategorize: () => void;
}) {
  const { formatMoney } = useMoneyFormat();
  const accountName = new Map(budget.accounts.map((a) => [a.id, a.name]));
  const parts = breakdownParts(facts, accountName);

  const content = (
    <>
      {!overlay ? (
        <View style={styles.detailHeader}>
          <Text style={styles.detailTitle}>{t('uncategorized.name')}</Text>
          <Pressable
            onPress={onClose}
            style={styles.detailClose}
            accessibilityRole="button"
            accessibilityLabel={t('uncategorized.close')}>
            <Text style={{ color: colors.muted, fontSize: 13 }}>✕</Text>
          </Pressable>
        </View>
      ) : null}

      <View style={styles.summaryCard}>
        <View style={styles.kvRow}>
          <Text style={styles.kvLabel}>{t('uncategorized.activity')}</Text>
          <Text style={styles.kvValue}>{formatMoney(facts.activity)}</Text>
        </View>
        <View style={styles.kvRow}>
          <Text style={styles.kvLabel}>{t('uncategorized.available')}</Text>
          <Text style={styles.kvValue}>{formatMoney(facts.available)}</Text>
        </View>
      </View>

      <View style={styles.summaryCard}>
        <Text style={styles.detailCardTitle}>
          {t('uncategorized.count', { count: facts.count })}
        </Text>
        {parts.map((p) => (
          <View key={p.label} style={styles.kvRow}>
            <Text style={styles.kvLabel} numberOfLines={1}>
              {p.label}
            </Text>
            <Text style={styles.kvValue}>{formatMoney(p.cents)}</Text>
          </View>
        ))}
        {/* The policy's own verdict: what happens to this money next month, or
            why it never reaches Ready to Assign at all. */}
        <Consequence facts={facts} />
      </View>

      <GhostButton label={t('uncategorized.openCategorize')} onPress={onOpenCategorize} />
    </>
  );

  if (overlay) {
    return (
      <OverlaySheet visible onClose={onClose} title={t('uncategorized.name')}>
        <ScrollView style={styles.overlayScroll} contentContainerStyle={{ gap: 0, paddingBottom: 8 }}>
          {content}
        </ScrollView>
      </OverlaySheet>
    );
  }
  return (
    <View style={styles.inspector}>
      <ScrollView contentContainerStyle={{ padding: 16 }}>{content}</ScrollView>
    </View>
  );
}
