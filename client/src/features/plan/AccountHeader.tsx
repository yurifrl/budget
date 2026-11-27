/**
 * The Plan's account header: with a cash account selected it reads the
 * account's BALANCE, the money its categories hold (IN CATEGORIES) and the
 * difference (READY TO ASSIGN); for a card, its DEBT, what the payment envelope
 * SET ASIDE and what it STILL HAS TO FUND; for "No account", the money filed
 * under no label. It is a VIEW of the one engine month, not a second ledger —
 * the line under the figures says how far this account's Ready to assign sits
 * from the budget-wide one (domain/accountFigures).
 */
import { Text, View } from 'react-native';

import type { AccountView } from '@/domain/accountFigures';
import { useMoneyFormat } from '@/ui/moneyFormat';
import { colors } from '@/ui/theme';
import { t } from './i18n';
import { styles } from './styles';

export function AccountHeader({ view }: { view: AccountView }) {
  const { formatMoney } = useMoneyFormat();
  const stats =
    view.kind === 'cash'
      ? [
          { label: t('account.balance'), value: formatMoney(view.balance) },
          { label: t('account.inCategories'), value: formatMoney(view.inCategories) },
          { label: t('account.ready'), value: formatMoney(view.ready), warn: view.ready < 0 },
        ]
      : view.kind === 'card'
        ? [
            { label: t('account.debt'), value: formatMoney(view.debt) },
            { label: t('account.setAside'), value: formatMoney(view.setAside) },
            { label: t('account.stillToFund'), value: formatMoney(view.stillToFund), warn: view.stillToFund > 0 },
          ]
        : [{ label: t('account.inCategories'), value: formatMoney(view.inCategories) }];

  // The one honest line: the per-account figure is a view, so say how far it is
  // from the budget-wide Ready to assign (or, cash only, admit an overdraw).
  const note =
    view.kind === 'cash' && view.ready < 0
      ? t('account.overAccount', { amount: formatMoney(-view.ready) })
      : view.kind === 'cash' && view.ready !== view.budgetReady
        ? t('account.differs', {
            amount: formatMoney(view.budgetReady),
            diff: formatMoney(view.ready - view.budgetReady),
          })
        : null;

  return (
    <View style={styles.accountHead}>
      <View style={styles.accountStats}>
        {stats.map((s) => (
          <View key={s.label} style={styles.accountStat}>
            <Text style={[styles.accountStatValue, s.warn && { color: colors.redFg }]} numberOfLines={1}>
              {s.value}
            </Text>
            <Text style={styles.accountStatLabel} numberOfLines={1}>
              {s.label}
            </Text>
          </View>
        ))}
      </View>
      {note ? <Text style={styles.accountNote}>{note}</Text> : null}
    </View>
  );
}
