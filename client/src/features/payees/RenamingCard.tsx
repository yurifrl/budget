/**
 * The Renaming card of Manage Payees: every renaming rule of the selected
 * payee ([match type] [text] and a remove button each, a + for another), the
 * "Apply to past transactions" confirm under a rule, and the plain note that
 * a rule only works on what is imported from now on. The same card serves an
 * ordinary payee and an account's transfer payee. A rule on the bank data
 * reads as a sentence; it opens the field editor to be changed, and is saved
 * by its own button (its value and its field are two controls, so leaving one
 * is not being done). An old rule that could not be converted says why.
 */

import { useState } from 'react';
import { Pressable, Text, TextInput, View } from 'react-native';

import type { PayeeRuleMatchType } from '@shared/domain/payee-rule-match';

import { tCommon } from '@shared/i18n/common';

import { useGetUnconvertedRulesQuery, type RenameRuleApplyResult } from '@/budget/data/api';
import type { PayeeAdminRow } from '@/budget/data/rows';
import { ruleConditionText } from '@/domain/fieldRule';
import { FieldRuleEditor } from '@/features/field-rules';
import { Combobox } from '@/ui/combobox';
import { SettingsCard, SettingsCardActions, SettingsCardButton, settingsCardText } from '@/ui/primitives/settingsCard';
import { displaySystemName } from '@/domain/systemNames';
import { colors } from '@/ui/theme';
import { ApplyPastConfirm } from './ApplyPastConfirm';
import { EvaluationOrder } from './EvaluationOrder';
import { t } from './i18n';
import {
  NEW_KEY,
  RULE_MATCH_LABEL,
  RULE_MATCH_ORDER,
  ruleMatchFromLabel,
  transferPayeeLabel,
  type EditorRow,
  type SavedRule,
} from './renameRules.logic';
import { styles } from './styles';
import { UnconvertedRuleItem } from './UnconvertedRules';
import { useRenameRules, type RenameRules } from './useRenameRules';

function RuleRow({
  budgetId,
  payeeId,
  row,
  rules,
  countText,
}: {
  budgetId: string;
  payeeId: string;
  row: EditorRow;
  rules: RenameRules;
  countText: (count: number) => string;
}) {
  const { edit, commit, pickMatchType, remove, openApply, closeApply, confirmApply, applyView } = rules;
  const isNew = row.ruleId === null;
  const isField = row.fields.matchType === 'field';
  const view = applyView?.ruleId === row.key ? applyView : null;
  return (
    <View style={styles.ruleBlock}>
      <View style={styles.ruleForm}>
        <Combobox
          value={RULE_MATCH_LABEL[row.fields.matchType]}
          onChangeText={(v) => {
            // Pick-only: a typed label counts when it is exactly one of them.
            const mt = ruleMatchFromLabel(v);
            if (mt && mt !== row.fields.matchType) pickMatchType(row.key, mt);
          }}
          options={RULE_MATCH_ORDER.map((mt) => ({ key: mt, label: RULE_MATCH_LABEL[mt] }))}
          onPick={(key) => pickMatchType(row.key, key as PayeeRuleMatchType)}
          chevron
          pickOnly
          style={styles.ruleMatcher}
          containerStyle={styles.ruleMatcherBox}
          accessibilityLabel={t('rule.matcherLabel')}
        />
        {isField ? (
          <View style={{ flex: 1 }} />
        ) : (
          <TextInput
            value={row.fields.condition}
            onChangeText={(v) => edit(row.key, { condition: v })}
            onEndEditing={() => void commit(row.key)}
            onSubmitEditing={() => void commit(row.key)}
            onBlur={() => void commit(row.key)}
            placeholder={t('rule.placeholder')}
            placeholderTextColor={colors.faint}
            editable={!row.saving}
            autoFocus={isNew}
            style={[styles.ruleInput, { flex: 1 }]}
            accessibilityLabel={t('rule.conditionLabel')}
          />
        )}
        <Pressable onPress={() => void remove(row.key)} accessibilityRole="button" accessibilityLabel={t('rule.remove')} hitSlop={8}>
          <Text style={styles.ruleRemove}>✕</Text>
        </Pressable>
      </View>
      {isField ? <FieldRule budgetId={budgetId} payeeId={payeeId} row={row} rules={rules} /> : null}
      {row.error ? (
        <Text style={settingsCardText.error} accessibilityRole="alert">
          {row.error}
        </Text>
      ) : null}
      {!isNew && !row.dirty && !view ? (
        <Pressable onPress={() => void openApply(row.key)} accessibilityRole="button" style={styles.ruleApply}>
          <Text style={styles.linkText}>{t('rule.applyLink')}</Text>
        </Pressable>
      ) : null}
      {view ? <ApplyPastConfirm view={view} countText={countText} onApply={() => void confirmApply()} onClose={closeApply} /> : null}
    </View>
  );
}

/** A rule on the bank data: the sentence it reads as, or its editor with the rows it would match, Cancel and Save. */
function FieldRule({ budgetId, payeeId, row, rules }: { budgetId: string; payeeId: string; row: EditorRow; rules: RenameRules }) {
  const [opened, setOpened] = useState(false);
  const { fields, dirty, saving, problem } = row;
  if (!dirty && !opened) {
    return (
      <View style={styles.fieldRule}>
        <Text style={styles.fieldRuleText}>{ruleConditionText({ match_type: fields.matchType, condition: fields.condition })}</Text>
        <Pressable onPress={() => setOpened(true)} accessibilityRole="button">
          <Text style={styles.linkText}>{t('rule.edit')}</Text>
        </Pressable>
      </View>
    );
  }
  return (
    <View style={styles.applyBox}>
      <FieldRuleEditor
        budgetId={budgetId}
        condition={fields.condition}
        tried={{ payeeId, ruleId: row.ruleId ?? undefined }}
        disabled={saving}
        onChange={(condition) => rules.edit(row.key, { condition })}
      />
      <SettingsCardActions>
        <SettingsCardButton
          label={tCommon('cancel')}
          grow
          disabled={saving}
          onPress={() => {
            setOpened(false);
            rules.cancel(row.key);
          }}
        />
        <SettingsCardButton
          label={t('rule.save')}
          primary
          grow
          busy={saving}
          disabled={!dirty || problem}
          onPress={() => {
            setOpened(false);
            void rules.commit(row.key);
          }}
        />
      </SettingsCardActions>
    </View>
  );
}

export function RenamingCard({
  budgetId,
  payee,
  onApplied,
  onRemoved,
}: {
  budgetId: string;
  payee: PayeeAdminRow;
  onApplied: (result: RenameRuleApplyResult) => void;
  onRemoved: (rule: Pick<SavedRule, 'match_type' | 'condition'>, restore: () => Promise<void>) => void;
}) {
  const rules = useRenameRules({ budgetId, payee, onApplied, onRemoved });
  const { data: unconverted } = useGetUnconvertedRulesQuery({ budgetId }, { skip: !budgetId });
  const isTransfer = payee.transfer_account_id !== null;
  const accountLabel = transferPayeeLabel(payee);
  const countText = (count: number) =>
    isTransfer
      ? t('apply.countTransfer', { count, account: payee.transfer_account_name ?? payee.name })
      : t('apply.countRename', { count, name: payee.name });
  const hasNewRow = rules.rows.some((r) => r.key === NEW_KEY);
  return (
    <SettingsCard>
      <Text style={settingsCardText.muted}>
        {isTransfer
          ? t('detail.renamingTransfer', { account: payee.transfer_account_name ?? accountLabel })
          : t('detail.renamingHint', { name: displaySystemName(payee.name) })}
      </Text>
      <EvaluationOrder key={payee.id} budgetId={budgetId} payee={payee}/>
      {rules.empty ? <Text style={settingsCardText.muted}>{t('rule.empty')}</Text> : null}
      {rules.rows
        .filter((row) => row.fields.matchType !== 'metadata')
        .map((row) => (
          <RuleRow key={row.key} budgetId={budgetId} payeeId={payee.id} row={row} rules={rules} countText={countText} />
        ))}
      {(unconverted ?? [])
        .filter((rule) => rule.payee_id === payee.id)
        .map((rule) => (
          <UnconvertedRuleItem
            key={rule.rule_id}
            budgetId={budgetId}
            rule={rule}
            action={{ label: t('old.write'), icon: 'plus', onPress: () => rules.openNew('field') }}
          />
        ))}
      <Pressable
        onPress={() => rules.openNew()}
        disabled={hasNewRow}
        accessibilityRole="button"
        accessibilityLabel={t('rule.add')}
        style={[styles.ruleAdd, hasNewRow && { opacity: 0.4 }]}>
        <Text style={styles.addRowBtn}>＋</Text>
      </Pressable>
      <Text style={settingsCardText.muted}>{t('rule.fromNowOn')}</Text>
    </SettingsCard>
  );
}
