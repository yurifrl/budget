/** The confirmation of a bulk approval (budget-ivus): every pair it takes, and what the rows lose, before anything is saved. */
import { StyleSheet, Text, View } from 'react-native';

import { milliToCents } from '@/budget/data/mapping';
import { useMoneyFormat } from '@/ui/moneyFormat';
import { Action, r, Sheet } from '@/ui/ReviewControls';
import { colors } from '@/ui/theme';

import { tCommon } from '@shared/i18n/common';

import { t } from './i18n';
import { kindNote, kindTitle, lostCategoryCount, lostCategoryLines, pairDates, type IdentityKind, type IdentityPair } from './identity.logic';

export function ApproveAllSheet({
  kind,
  pairs,
  categoryName,
  busy,
  onClose,
  onConfirm,
}: {
  kind: IdentityKind;
  pairs: readonly IdentityPair[];
  categoryName: (id: string) => string;
  busy: boolean;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const { formatMoney, formatDateShort } = useMoneyFormat();
  const lost = lostCategoryCount(pairs);
  const refused = pairs.filter((p) => p.candidate.rule).length;
  return (
    <Sheet
      title={kindTitle(kind)}
      close={onClose}
      footer={
        <View style={r.inline}>
          <Action fill label={tCommon('cancel')} onPress={onClose} />
          <Action fill active icon="check" label={t('identity.confirm', { count: pairs.length })} disabled={busy} onPress={onConfirm} />
        </View>
      }>
      <Text style={r.note}>{kindNote(kind)}</Text>
      <Text style={r.bold}>{t('identity.confirmBody', { count: pairs.length })}</Text>
      <Text style={lost > 0 ? styles.warn : r.note}>{lost > 0 ? t('identity.losesCount', { count: lost }) : t('identity.losesNone')}</Text>
      {refused > 0 ? <Text style={styles.warn}>{t('bulk.includesRefused', { count: refused })}</Text> : null}
      <View>
        {pairs.map((pair) => (
          <View key={pair.leg.transaction_id} style={styles.row}>
            <View style={r.inline}>
              <Text style={[styles.accounts, r.flex]}>
                {t('identity.pairAccounts', { from: pair.leg.account_name, to: pair.candidate.account_name })}
              </Text>
              <Text style={styles.amount}>{formatMoney(Math.abs(milliToCents(pair.leg.amount)))}</Text>
            </View>
            <Text style={styles.meta}>
              {[pairDates(pair, formatDateShort), pair.leg.payee_name].filter(Boolean).join(' · ')}
            </Text>
            {lostCategoryLines(pair, categoryName).map((line) => (
              <Text key={line} style={styles.warn}>
                {line}
              </Text>
            ))}
          </View>
        ))}
      </View>
    </Sheet>
  );
}

const styles = StyleSheet.create({
  row: { gap: 2, paddingVertical: 8, borderTopWidth: 1, borderTopColor: colors.border2 },
  accounts: { color: colors.text, fontSize: 13, fontWeight: '600' },
  amount: { color: colors.text, fontSize: 13, fontVariant: ['tabular-nums'] },
  meta: { color: colors.muted, fontSize: 12 },
  warn: { color: colors.yellowPillFg, fontSize: 12 },
});
