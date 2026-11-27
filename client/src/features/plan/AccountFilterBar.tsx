/**
 * The Plan's "by account" chip row: All accounts, one chip per open on-budget
 * account, and "No account" when rows carry no label. It narrows the same grid
 * as the person row (both apply). Selection lives in redux
 * (`setAccountFilter`); which account a row is filed under is
 * `domain/accountFilter`'s one rule.
 */
import { Pressable, ScrollView, Text, View } from 'react-native';

import { useAppDispatch, useAppSelector } from '@/state/hooks';
import { selectAccountFilter, setAccountFilter } from '@/state/ui';

import {
  ACCOUNT_ALL,
  ACCOUNT_NONE,
  accountChips,
  accountName,
  accountOwners,
  hasUnlabelledRows,
  type AccountFilter,
} from '@/domain/accountFilter';
import type { Budget } from '@/domain/types';
import { useBudgetShell } from '@/shell/context';
import { colors } from '@/ui/theme';

import { t } from './i18n';
import { styles } from './styles';

export function AccountFilterBar({
  budget,
  caption,
}: {
  budget: Budget;
  /** One line under the chips: what the selection means here; null hides it. */
  caption: string | null;
}) {
  const dispatch = useAppDispatch();
  const { isPhone } = useBudgetShell();
  const selected = useAppSelector(selectAccountFilter);
  const accounts = accountChips(budget);
  const showNone = hasUnlabelledRows(budget, accountOwners(budget));
  // Nothing to file under and nothing filed: the row would only offer "All".
  if (accounts.length === 0 && !showNone) return null;
  const options: { key: string; label: string; a11y: string }[] = [
    { key: ACCOUNT_ALL, label: t('account.all'), a11y: t('account.all') },
    ...accounts.map((a) => ({ key: a.id, label: a.name, a11y: a.name })),
    ...(showNone ? [{ key: ACCOUNT_NONE, label: t('account.none'), a11y: t('account.none') }] : []),
  ];
  return (
    <View style={styles.accountBar}>
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={{ gap: 8, alignItems: 'center' }}
        accessibilityRole="radiogroup"
        accessibilityLabel={t('account.title')}>
        {isPhone ? null : <Text style={styles.accountBarLabel}>{t('account.label')}</Text>}
        {options.map((o) => {
          const on = selected === o.key;
          return (
            <Pressable
              key={o.key}
              accessibilityRole="radio"
              accessibilityState={{ checked: on }}
              accessibilityLabel={t('account.option', { name: o.a11y })}
              onPress={() => dispatch(setAccountFilter(o.key))}
              style={[styles.chip, on && styles.chipActive]}>
              <Text style={[styles.chipText, on && { color: colors.white }]} numberOfLines={1}>
                {o.label}
              </Text>
            </Pressable>
          );
        })}
      </ScrollView>
      {selected !== ACCOUNT_ALL && caption ? (
        <Text style={styles.accountCaption}>{caption}</Text>
      ) : null}
    </View>
  );
}

/** One line under the chips: which categories the selection lists. */
export function accountCaption(budget: Budget, account: AccountFilter): string | null {
  if (account === ACCOUNT_ALL) return null;
  if (account === ACCOUNT_NONE) return t('account.captionNone');
  return t('account.captionAccount', { name: accountName(budget, account) ?? t('account.none') });
}
