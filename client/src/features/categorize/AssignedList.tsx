/**
 * The Transfers tab's "Assigned" list (budget-dldp): the steps that can still
 * be taken back, newest first — rows assigned to an account, and the standing
 * answers applied to a payee's rows (budget-oe8f). It is where a person finds
 * a choice after its toast is gone: each line names the text, what the step
 * did, how many rows still hold it, and has Undo, which takes the whole step
 * back (rows, mirrors and the rule it saved).
 */

import { StyleSheet, Text, View } from 'react-native';

import type { TransferAssignment } from '@/budget/data/api';
import { milliToCents } from '@/budget/data/mapping';
import { GhostButton } from '@/ui/bits';
import { useMoneyFormat } from '@/ui/moneyFormat';
import { colors, radius } from '@/ui/theme';

import { t } from './i18n';
import { identityStepText } from './transferPayees.logic';

export function AssignedList({
  assignments,
  onUndo,
}: {
  assignments: readonly TransferAssignment[];
  onUndo: (assignmentId: string) => void;
}) {
  const { formatMoney, formatDateShort } = useMoneyFormat();
  if (assignments.length === 0) return null;
  return (
    <>
      <Text style={styles.sub}>{t('assigned.heading')}</Text>
      <View style={styles.card}>
        {assignments.map((a, i) => (
          <View key={a.id} style={[styles.row, i > 0 && styles.rowBorder]}>
            <View style={styles.main}>
              <Text style={styles.text} numberOfLines={2}>
                {a.kind === 'identity' ? identityStepText(a.identity_kind) : (a.text ?? t('row.unnamed'))}
              </Text>
              <Text style={styles.meta} numberOfLines={2}>
                {[
                  a.kind === 'identity'
                    ? a.account_name
                      ? t('assigned.identityTo', { account: a.account_name })
                      : t('assigned.identityMany')
                    : a.kind === 'answer'
                    ? a.category_name
                      ? t('assigned.answerCategory', { payee: a.payee_name ?? '', category: a.category_name })
                      : a.account_name
                        ? t('assigned.answerTransfer', { payee: a.payee_name ?? '', account: a.account_name })
                        : t('assigned.answerTransferAnywhere', { payee: a.payee_name ?? '' })
                    : a.account_name
                      ? t('assigned.accounts', { from: a.source_account_name ?? '', to: a.account_name })
                      : t('assigned.accountsMany', { from: a.source_account_name ?? '' }),
                  a.kind === 'identity' ? t('assigned.transfers', { count: a.still_linked }) : t('assigned.rows', { count: a.still_linked }),
                  formatMoney(Math.abs(milliToCents(a.amount))),
                  formatDateShort(a.created_at.slice(0, 10)),
                  ...(a.rule_kept ? [t('assigned.withRule')] : []),
                ].join(' · ')}
              </Text>
            </View>
            <GhostButton label={t('undo')} onPress={() => onUndo(a.id)} />
          </View>
        ))}
      </View>
    </>
  );
}

const styles = StyleSheet.create({
  sub: { color: colors.faint, fontSize: 10, fontWeight: '700', letterSpacing: 0.7, marginTop: 2 },
  card: { backgroundColor: colors.card, borderWidth: 1, borderColor: colors.border, borderRadius: radius.sm, overflow: 'hidden' },
  row: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8, paddingVertical: 8, paddingHorizontal: 12 },
  rowBorder: { borderTopWidth: 1, borderTopColor: colors.border2 },
  main: { flexBasis: 220, flexGrow: 1, minWidth: 0 },
  text: { color: colors.text, fontSize: 13 },
  meta: { color: colors.muted, fontSize: 11 },
});
