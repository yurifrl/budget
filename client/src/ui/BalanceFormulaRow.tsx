/**
 * YNAB-style balance formula row — Cleared + Uncleared = Working, laid out as
 * value-over-label terms joined by + and = separators. Cleared and Working are
 * green; the uncleared term is green when non-negative and red when negative.
 * `compact` (phone) shortens the labels so the identity stays on one line
 * inside the stacked header; the parent owns horizontal padding.
 * `hero` (phone, YNAB iOS parity) renders the big centered Working Balance
 * value with an expand chevron; tapping it reveals the Cleared + Uncleared
 * terms inline. The same Term pair backs both modes, so there is no duplicate
 * formula rendering.
 * Sums come from the account's cleared/uncleared aggregates, so the identity
 * holds for a single account and for the all-accounts aggregate alike.
 * `settled` (optional) appends the bank's own figure after the working
 * balance — a card's client-visible debts only say "owed" once the bank
 * counts its billed installments and received payments.
 */

import { useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';

import { useMoneyFormat } from './moneyFormat';
import { t } from './text/i18n';

import type { Cents } from '@/domain/types';
import { colors } from '@/ui/theme';

function Term({ label, cents }: { label: string; cents: Cents }) {
  const { formatMoney } = useMoneyFormat();
  return (
    <View style={styles.term}>
      <Text style={[styles.value, cents < 0 && styles.valueNeg]}>{formatMoney(cents)}</Text>
      <Text style={styles.label}>{label}</Text>
    </View>
  );
}

export function BalanceFormulaRow({
  cleared,
  uncleared,
  working,
  settled = null,
  compact = false,
  hero = false,
}: {
  cleared: Cents;
  uncleared: Cents;
  working: Cents;
  /**
   * The bank's own figure, when it differs from the working balance (a card's
   * pending installments and received payments count there, lone pending
   * purchases do not). Null hides the term.
   */
  settled?: Cents | null;
  /** Phone: short labels + no inset so all three terms fit on one line. */
  compact?: boolean;
  /** Phone hero: big centered working balance, chevron expands the formula. */
  hero?: boolean;
}) {
  const { formatMoney } = useMoneyFormat();
  const [expanded, setExpanded] = useState(false);

  if (hero) {
    return (
      <View style={styles.hero}>
        <View style={styles.heroRow}>
          <Text style={[styles.heroValue, working < 0 && styles.valueNeg]}>
            {formatMoney(working)}
          </Text>
          <Pressable
            hitSlop={8}
            onPress={() => setExpanded((v) => !v)}
            accessibilityRole="button"
            accessibilityLabel={expanded ? t('balance.hide') : t('balance.show')}
          >
            <Ionicons
              name={expanded ? 'chevron-up' : 'chevron-down'}
              size={16}
              color={colors.faint}
            />
          </Pressable>
        </View>
        {settled === null ? null : (
          <View style={styles.heroSettled}>
            <Text style={[styles.settledValue, settled < 0 && styles.valueNeg]}>
              {formatMoney(settled)}
            </Text>
            <Text style={styles.label}>{t('balance.settledFull')}</Text>
          </View>
        )}
        {expanded ? (
          <View style={styles.heroDetail}>
            <Term label={t('balance.cleared')} cents={cleared} />
            <Text style={styles.op}>+</Text>
            <Term label={t('balance.uncleared')} cents={uncleared} />
          </View>
        ) : null}
      </View>
    );
  }

  return (
    <View style={styles.row}>
      <Term label={compact ? t('balance.cleared') : t('balance.clearedFull')} cents={cleared} />
      <Text style={styles.op}>+</Text>
      <Term label={compact ? t('balance.uncleared') : t('balance.unclearedFull')} cents={uncleared} />
      <Text style={styles.op}>=</Text>
      <Term label={compact ? t('balance.working') : t('balance.workingFull')} cents={working} />
      {settled === null ? null : (
        <>
          <View style={styles.divider} />
          <Term
            label={compact ? t('balance.settled') : t('balance.settledFull')}
            cents={settled}
          />
        </>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 14,
    paddingVertical: 10,
    flexWrap: 'wrap',
  },
  hero: { alignItems: 'center', paddingVertical: 4 },
  heroRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  heroValue: {
    color: colors.greenPillFg,
    fontSize: 28,
    fontWeight: '800',
    fontVariant: ['tabular-nums'],
  },
  heroDetail: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 14,
    marginTop: 4,
  },
  heroSettled: { alignItems: 'center', marginTop: 2 },
  settledValue: {
    color: colors.greenPillFg,
    fontSize: 15,
    fontWeight: '800',
    fontVariant: ['tabular-nums'],
  },
  divider: { width: 1, alignSelf: 'stretch', backgroundColor: colors.border },
  term: { gap: 1 },
  value: {
    color: colors.greenPillFg,
    fontSize: 17,
    fontWeight: '800',
    fontVariant: ['tabular-nums'],
  },
  valueNeg: { color: colors.redFg },
  label: { color: colors.faint, fontSize: 11 },
  op: { color: colors.muted, fontSize: 15, fontWeight: '700' },
});