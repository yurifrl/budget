/**
 * The one control of a payee's standing answer (budget-oe8f): three states,
 * no mode radio and no "treat as transfer" rule. "No answer" leaves its rows
 * waiting; "Category" fills them with the category picked below; "Transfer"
 * says they move money between the person's own accounts, with an optional
 * account for where a missing other side would be created.
 *
 * Every pick saves at once and the server says what it did: those sentences
 * are `admin.answerLines`, shown under the card until the next save.
 */

import { useState } from 'react';
import { Pressable, Text, View } from 'react-native';

import { apiErrorMessage } from '@/platform/api/baseQuery';
import { labels } from '@shared/i18n';
import type { PayeeAnswer } from '@shared/domain/payees';

import type { PayeeAdminRow } from '@/budget/data/rows';
import { defaultGroup } from '@/domain/pickable';
import { displaySystemName } from '@/domain/systemNames';
import { AccountDropdown } from '@/ui/dropdown/AccountDropdown';
import { CategoryDropdown } from '@/ui/dropdown/CategoryDropdown';
import { useBudgetMonth } from '@/state/useBudgetMonth';
import { t } from './i18n';
import { styles } from './styles';
import type { PayeeAdmin } from './usePayeeAdmin';

type AnswerKind = 'none' | 'category' | 'transfer';

const ANSWER_KINDS: readonly AnswerKind[] = ['none', 'category', 'transfer'];

const ANSWER_LABELS: Record<AnswerKind, { title: string; sub: string }> = {
  none: labels(t, { title: 'answer.none.title', sub: 'answer.none.sub' }),
  category: labels(t, { title: 'answer.category.title', sub: 'answer.category.sub' }),
  transfer: labels(t, { title: 'answer.transfer.title', sub: 'answer.transfer.sub' }),
};

export function PayeeAnswerCard({ admin, payee }: { admin: PayeeAdmin; payee: PayeeAdminRow }) {
  const { budgetId, pickerBudget, activeMonth, addCategory, saveAnswer, answerSaving, answerLines, setError, closedIds } = admin;
  // The kind the card shows: the saved answer, or the kind the person just
  // picked while its value is still empty (a category answer needs a category).
  const [draftKind, setDraftKind] = useState<AnswerKind | null>(null);
  const saved: AnswerKind = payee.answer?.kind ?? 'none';
  const kind = draftKind ?? saved;

  const bm = useBudgetMonth(pickerBudget, activeMonth);
  const categoryId = payee.answer?.kind === 'category' ? payee.answer.category_id : null;
  const accountId = payee.answer?.kind === 'transfer' ? payee.answer.account_id : null;

  const commit = (answer: PayeeAnswer | null) => {
    setDraftKind(null);
    void saveAnswer(answer);
  };

  /**
   * Picking a kind. The saved kind again changes nothing (it only re-opens its
   * picker); "No answer" and "Transfer" are complete on their own and save at
   * once; "Category" waits for the category below.
   */
  const pickKind = (next: AnswerKind) => {
    if (next === saved || next === 'category') {
      setDraftKind(next);
      return;
    }
    commit(next === 'transfer' ? { kind: 'transfer', account_id: null } : null);
  };

  const createCategory = async (query: string) => {
    const group = pickerBudget && defaultGroup(pickerBudget.groups);
    if (!group || !query || !pickerBudget) return;
    try {
      const created = await addCategory({
        budgetId,
        groupId: group.id,
        name: query,
        sortOrder: pickerBudget.categories.length,
      }).unwrap();
      commit({ kind: 'category', category_id: created.id });
    } catch (err) {
      setError(apiErrorMessage(err, t('error.createCategory')));
    }
  };

  const current = pickerBudget?.categories.find((c) => c.id === categoryId) ?? null;
  const categoryPlaceholder = current
    ? `${current.name} (${displaySystemName(pickerBudget?.groups.find((g) => g.id === current.groupId)?.name ?? '')})`
    : t('picker.none');
  const accounts = (pickerBudget?.accounts ?? []).filter((a) => a.onBudget && !closedIds.has(a.id));

  return (
    <>
      {ANSWER_KINDS.map((option) => (
        <Pressable
          key={option}
          onPress={() => pickKind(option)}
          disabled={answerSaving}
          style={styles.radioRow}
          accessibilityRole="radio"
          accessibilityState={{ selected: kind === option, disabled: answerSaving }}>
          <Text style={[styles.radioDot, kind === option && styles.radioDotOn]}>{kind === option ? '●' : '○'}</Text>
          <View style={styles.radioText}>
            <Text style={styles.radioTitle}>{ANSWER_LABELS[option].title}</Text>
            <Text style={styles.radioSub}>{ANSWER_LABELS[option].sub}</Text>
          </View>
        </Pressable>
      ))}

      {kind === 'category' && pickerBudget ? (
        <>
          <Text style={styles.pickerLabel}>{t('answer.category.label')}</Text>
          <CategoryDropdown
            categories={pickerBudget.categories}
            groups={pickerBudget.groups}
            bundles={pickerBudget.bundles}
            currentCategoryId={categoryId}
            bm={bm}
            onPick={(picked) => (picked ? commit({ kind: 'category', category_id: picked }) : commit(null))}
            onCreate={(query) => void createCategory(query)}
            placeholder={categoryPlaceholder}
            chevron
            accessibilityLabel={t('answer.category.label')}
          />
        </>
      ) : null}

      {kind === 'transfer' && pickerBudget ? (
        <>
          <Text style={styles.pickerLabel}>{t('answer.transfer.accountLabel')}</Text>
          <AccountDropdown
            accounts={accounts}
            currentAccountId={accountId}
            onPick={(picked) => commit({ kind: 'transfer', account_id: picked })}
            placeholder={t('answer.transfer.noAccount')}
            chevron
            accessibilityLabel={t('answer.transfer.accountLabel')}
          />
          {accountId ? (
            <Pressable onPress={() => commit({ kind: 'transfer', account_id: null })} accessibilityRole="button">
              <Text style={styles.linkText}>{t('answer.transfer.clearAccount')}</Text>
            </Pressable>
          ) : null}
        </>
      ) : null}

      {answerLines.map((line) => (
        <Text key={line} style={styles.radioSub}>
          {line}
        </Text>
      ))}
    </>
  );
}
