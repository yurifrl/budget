/**
 * The Categorize selection bar: the shared selection pill with the count and
 * total of the selected rows, the tab's bulk actions and "Clear".
 *
 * - None and Bundles: "Categorize as…" (one category for all of them; the
 *   list opens upward, the bar sits at the bottom) and "Leave uncategorized".
 * - Transfers: "Accept", "Not a transfer" and "Leave uncategorized", each
 *   offered for the whole selection or disabled with the reason written under
 *   the buttons. "Not a transfer" on Jev's answers cannot be undone, so it
 *   asks first, in the bar, with the count it cannot undo.
 */

import { useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';

import { tCommon } from '@shared/i18n/common';

import { useMoneyFormat } from '@/ui/moneyFormat';
import { SelectionPill, SelectionPillButton, SelectionPillDivider } from '@/ui/SelectionPill';
import { colors } from '@/ui/theme';

import { CategoryPicker } from './CategorizeBits';
import { t } from './i18n';
import type { CategorizeViewMode } from './tabs.logic';
import { bulkTransferOffer } from './transferSelection.logic';
import type { CategorizeSelection } from './useCategorizeSelection';

export function CategorizeSelectionBar({
  budgetId,
  view,
  selection,
  disabled,
  bottom,
}: {
  budgetId: string | null;
  view: CategorizeViewMode;
  selection: CategorizeSelection;
  /** A request is in flight or the list is reloading: the bulk actions wait. */
  disabled: boolean;
  bottom: number;
}) {
  const { formatMoney } = useMoneyFormat();
  const { count } = selection;
  if (count === 0) return null;
  return (
    <SelectionPill count={t('select.count', { count, total: formatMoney(selection.totalCents) })} bottom={bottom}>
      <SelectionPillDivider />
      {view === 'transfers' ? (
        <TransferActions selection={selection} disabled={disabled} />
      ) : (
        <>
          <CategoryPicker
            budgetId={budgetId}
            disabled={disabled}
            onPick={selection.queue.categorize}
            placeholder={t('select.categorizeAs')}
            label={t('select.categorizeAsA11y', { count })}
            style={styles.picker}
            dropUp
          />
          <SelectionPillButton
            icon="remove-circle-outline"
            label={t('one.skip')}
            onPress={selection.queue.leave}
            disabled={disabled}
          />
          <ClearButton selection={selection} />
        </>
      )}
    </SelectionPill>
  );
}

function ClearButton({ selection }: { selection: CategorizeSelection }) {
  return (
    <>
      <SelectionPillDivider />
      <SelectionPillButton
        icon="close"
        label={t('select.clear')}
        accessibilityLabel={t('select.clearA11y')}
        onPress={selection.clear}
      />
    </>
  );
}

/** The Transfers actions, the reasons a blocked one is off, and the ask before an undoable-only-in-part refusal. */
function TransferActions({ selection, disabled }: { selection: CategorizeSelection; disabled: boolean }) {
  const { plan } = selection.transfers;
  const offer = bulkTransferOffer(plan);
  const [asking, setAsking] = useState(false);
  if (asking) {
    return (
      <>
        <View style={styles.ask}>
          <Text style={styles.askText}>{t('select.refuseConfirm', { count: plan.count })}</Text>
          <Text style={styles.note}>
            {plan.refuse.irreversible === plan.count
              ? t('select.refuseIrreversibleAll', { count: plan.count })
              : t('select.refuseIrreversible', { count: plan.refuse.irreversible })}
          </Text>
        </View>
        <SelectionPillButton
          icon="close-circle-outline"
          label={t('select.refuseConfirmYes', { count: plan.count })}
          disabled={disabled}
          onPress={() => {
            setAsking(false);
            selection.transfers.refuse();
          }}
        />
        <SelectionPillButton label={tCommon('cancel')} onPress={() => setAsking(false)} />
      </>
    );
  }
  const reasons = [
    offer.acceptBlocked > 0 ? t('select.acceptBlocked', { count: offer.acceptBlocked }) : null,
    offer.leaveBlocked > 0 ? t('select.leaveBlocked', { count: offer.leaveBlocked }) : null,
  ].filter((line): line is string => line !== null);
  return (
    <>
      <SelectionPillButton
        icon="swap-horizontal"
        label={t('transfer.accept')}
        disabled={disabled || offer.acceptBlocked > 0}
        onPress={selection.transfers.accept}
      />
      <SelectionPillButton
        icon="close-circle-outline"
        label={t('transfer.refuse')}
        disabled={disabled}
        onPress={() => (plan.refuse.irreversible > 0 ? setAsking(true) : selection.transfers.refuse())}
      />
      {offer.leaveOffered ? (
        <SelectionPillButton
          icon="remove-circle-outline"
          label={t('one.skip')}
          disabled={disabled || offer.leaveBlocked > 0}
          onPress={selection.transfers.leave}
        />
      ) : null}
      <ClearButton selection={selection} />
      {reasons.length > 0 ? <Text style={styles.reasons}>{reasons.join(' · ')}</Text> : null}
    </>
  );
}

const styles = StyleSheet.create({
  picker: { width: 190, marginHorizontal: 4 },
  ask: { marginHorizontal: 6, maxWidth: 360, flexShrink: 1 },
  askText: { color: colors.white, fontSize: 14, fontWeight: '600' },
  note: { color: 'rgba(255,255,255,0.75)', fontSize: 12 },
  reasons: { flexBasis: '100%', textAlign: 'center', color: 'rgba(255,255,255,0.75)', fontSize: 12, marginTop: 2 },
});
