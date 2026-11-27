/**
 * The Plan's account header: with a cash account selected it reads the
 * account's BALANCE, the money its categories hold (IN CATEGORIES) and the
 * difference (READY TO ASSIGN); for a card, its DEBT, what the payment envelope
 * SET ASIDE and what it STILL HAS TO FUND; for "No account", the money filed
 * under no label. It is a VIEW of the one engine month, not a second ledger —
 * the line under the figures says so in one plain sentence: which account the
 * page shows, and what the whole budget's Ready to Assign is
 * (domain/accountFigures).
 */
import { Text, View } from 'react-native';

import type { AccountView } from '@/domain/accountFigures';
import { useMoneyFormat } from '@/ui/moneyFormat';
import { colors } from '@/ui/theme';
import { t } from './i18n';
import { styles } from './styles';

export function AccountHeader({ view, phone = false }: { view: AccountView; phone?: boolean }) {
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

  // Cash only, and only when the account has some: IN CATEGORIES holds the
  // account's Uncategorized row too (the page's first row), so the figures say
  // what part of that number has no category yet — no arithmetic left to the
  // reader.
  const includes =
    view.kind === 'cash' && view.uncategorized > 0
      ? t('account.includesUncategorized', { amount: formatMoney(view.uncategorized) })
      : null;
  // One plain sentence, no arithmetic at the reader: name the account the page
  // shows and the budget-wide figure it sits beside (or, cash only, that the
  // categories hold more than the account does). Same rule as before: the line
  // appears when the two figures differ.
  const note =
    view.kind === 'cash' && view.ready < 0
      ? t('account.overAccount', { amount: formatMoney(-view.ready) })
      : view.kind === 'cash' && view.account && view.ready !== view.budgetReady
        ? t('account.onlyAccount', {
            name: view.account.name,
            amount: formatMoney(view.budgetReady),
          })
        : null;

  return (
    <View style={[styles.accountHead, phone && { flexBasis: '100%', marginLeft: 0 }]}>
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
      {includes ? <Text style={styles.accountNote}>{includes}</Text> : null}
    </View>
  );
}
