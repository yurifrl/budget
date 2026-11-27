/**
 * YNAB's delete dialog (docs/ynab-plan-parity.md §2, budget-euff): the body of
 * the three-case delete. The plan grid's popover and the phone's category page
 * each supply their own card and backdrop; this owns the copy, the destination
 * pick and the two buttons, so both surfaces ask the same question.
 *
 * The case comes from `categoryDeletePlan` (loaded data); the API enforces the
 * same rule and answers `category_needs_destination` when the client could not
 * see a row (a scheduled transaction, for example), which re-opens this dialog.
 */
import { useMemo, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { pickableCategories } from '@/domain/pickable';
import type { CategoryDeletePlan } from '@/domain/planSelection';
import type { Budget, MonthKey } from '@/domain/types';
import { useBudgetMonth } from '@/state/useBudgetMonth';
import { useMoneyFormat } from '@/ui/moneyFormat';
import { colors, radius } from '@/ui/theme';
import { tCommon } from '@shared/i18n/common';

import { t } from './i18n';
import { ToDropdown } from './MoveMoneySheet';

export function DeleteCategoryPrompt({
  plan,
  name,
  budget,
  month,
  error,
  stranded = false,
  onCancel,
  onConfirm,
}: {
  plan: CategoryDeletePlan;
  /** The category's name when exactly one is being deleted (YNAB names it). */
  name: string | null;
  budget: Budget;
  month: MonthKey;
  /** A server refusal to show under the buttons (the caller's last answer). */
  error?: string | null;
  /**
   * The Deleted categories row instead of a live category: nothing is being
   * deleted here, the money left on categories deleted earlier is being moved.
   */
  stranded?: boolean;
  onCancel: () => void;
  /** `null` = no destination: the assigned money returns to Ready to Assign. */
  onConfirm: (destination: string | null) => void;
}) {
  const { formatMoney } = useMoneyFormat();
  const bm = useBudgetMonth(budget, month);
  const [destination, setDestination] = useState<string | null>(null);

  const deleting = plan.plain.length + plan.toRta.length + plan.toDestination.length;
  const needsDestination = plan.dialog === 'destination';
  // None of the rows being deleted can receive the money: they are about to be
  // tombstoned, so the picker lists live spending categories only.
  const choices = useMemo(() => {
    const going = new Set([...plan.toDestination, ...plan.toRta, ...plan.plain]);
    return pickableCategories(
      budget.categories.filter((c) => !going.has(c.id)),
      budget.groups,
    );
  }, [plan, budget.categories, budget.groups]);

  const blocked = needsDestination && destination === null;
  const single = name !== null;

  return (
    <View style={styles.root}>
      <Text style={styles.title}>{t(stranded ? 'delete.strandedTitle' : 'delete.title')}</Text>
      {needsDestination ? (
        <>
          <Text style={styles.body}>
            {stranded
              ? t('delete.strandedBody', { count: plan.toDestination.length })
              : single
                ? t('delete.reassignBody', { name })
                : t('delete.reassignBodyMany', { count: plan.toDestination.length })}
          </Text>
          <Text style={styles.label}>{t('delete.selectCategory')}</Text>
          <ToDropdown
            categories={choices}
            groups={budget.groups}
            bundles={budget.bundles}
            fromId={null}
            selectedTo={destination ?? undefined}
            readyToAssign={bm.readyToAssign}
            bm={bm}
            rta={false}
            placeholder={t('delete.selectCategory')}
            onPick={(id) => setDestination(id)}
          />
          <Text style={styles.body}>{t('delete.reassignHeading')}</Text>
          <View style={styles.bullets}>
            <Text style={styles.bullet}>• {t('delete.bulletTransactions', { count: plan.transactions })}</Text>
            <Text style={styles.bullet}>• {t('delete.bulletAssigned')}</Text>
            <Text style={styles.bullet}>• {t('delete.bulletAvailable')}</Text>
          </View>
          {plan.toRta.length > 0 ? (
            <Text style={styles.body}>{t('delete.alsoRta', { amount: formatMoney(plan.rtaMoney) })}</Text>
          ) : null}
        </>
      ) : (
        <Text style={styles.body}>
          {single ? t('delete.rtaBody', { name }) : t('delete.rtaBodyMany', { count: deleting })}
        </Text>
      )}
      {error ? <Text style={styles.error}>{error}</Text> : null}
      <View style={styles.buttons}>
        <Pressable onPress={onCancel} style={styles.btn} accessibilityRole="button">
          <Text style={styles.btnText}>{tCommon('cancel')}</Text>
        </Pressable>
        <Pressable
          onPress={() => onConfirm(needsDestination ? destination : null)}
          disabled={blocked}
          style={[styles.btn, blocked && styles.btnDimmed]}
          accessibilityRole="button">
          <Text style={[styles.btnText, styles.btnDanger]}>{tCommon('delete')}</Text>
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { paddingHorizontal: 14, paddingTop: 10, paddingBottom: 10, gap: 6 },
  title: { color: colors.text, fontSize: 15, fontWeight: '800' },
  body: { color: colors.muted, fontSize: 12, lineHeight: 17 },
  bullets: { gap: 2, paddingLeft: 2 },
  bullet: { color: colors.muted, fontSize: 12, lineHeight: 17 },
  label: { color: colors.muted, fontSize: 11, fontWeight: '700', marginTop: 4 },
  error: { color: colors.redFg, fontSize: 12, lineHeight: 17 },
  buttons: { flexDirection: 'row', justifyContent: 'flex-end', gap: 8, marginTop: 6 },
  btn: { paddingHorizontal: 12, paddingVertical: 7 },
  btnDimmed: { opacity: 0.45 },
  btnText: { color: colors.text, fontSize: 13, fontWeight: '700' },
  btnDanger: { color: colors.redFg },
});

/** The card the grid hosts the prompt in: a fixed-width popover, like the rest. */
export const deleteCardStyle = StyleSheet.create({
  card: {
    position: 'absolute',
    zIndex: 41,
    width: 320,
    backgroundColor: colors.card,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.sm,
    boxShadow: '0 4px 16px rgba(0, 0, 0, 0.45)',
  },
}).card;
