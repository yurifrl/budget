/**
 * Old rules on the raw bank data that could not become "Bank data" rules (budget-xbap): the notice above the payee
 * list, the sheet that lists them, and one of them with its reason, what to do and Remove. They still work,
 * on the bank's JSON, until that is deleted; the server refuses to store such a rule again, so removing one is asked first and has no Undo.
 */

import { useState } from 'react';
import { Platform, StyleSheet, Text, View } from 'react-native';

import { tCommon } from '@shared/i18n/common';

import { useGetUnconvertedRulesQuery, useRemovePayeeRenameRuleMutation, type UnconvertedRule } from '@/budget/data/api';
import { displaySystemName } from '@/domain/systemNames';
import { apiErrorMessage } from '@/platform/api/baseQuery';
import { SettingsConfirm, settingsCardText } from '@/ui/primitives/settingsCard';
import { Action, Glyph, Sheet, r } from '@/ui/ReviewControls';
import { colors } from '@/ui/theme';
import { t } from './i18n';
import { unconvertedAdvice, unconvertedReason } from './renameRules.logic';

export function UnconvertedRuleItem({
  budgetId,
  rule,
  showPayee,
  action,
}: {
  budgetId: string;
  rule: UnconvertedRule;
  /** Name the payee (the list of all of them). */
  showPayee?: boolean;
  /** The way to a new rule. */
  action: { label: string; icon: 'plus' | 'arrow-right'; onPress: () => void };
}) {
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [remove, removing] = useRemovePayeeRenameRuleMutation();
  const advice = unconvertedAdvice(rule.reason);
  const confirm = async () => {
    setError(null);
    try {
      await remove({ budgetId, payeeId: rule.payee_id, ruleId: rule.rule_id }).unwrap();
    } catch (err) {
      setError(apiErrorMessage(err, t('error.removeRule')));
      setAsking(false);
    }
  };
  return (
    <View style={r.item}>
      {showPayee ? <Text style={r.sub}>{displaySystemName(rule.payee_name)}</Text> : null}
      <Text style={r.eyebrow}>{t('old.expression')}</Text>
      <Text style={styles.expression} selectable>
        {rule.condition}
      </Text>
      <Text style={styles.reason}>
        {unconvertedReason(rule.reason)}
        {rule.rows === null ? '' : ` ${t('old.rows', { count: rule.rows })}`}
      </Text>
      {showPayee ? null : <Text style={r.note}>{t('old.works')}</Text>}
      {advice ? <Text style={r.note}>{advice}</Text> : null}
      {error ? (
        <Text style={settingsCardText.error} accessibilityRole="alert">
          {error}
        </Text>
      ) : null}
      {asking ? (
        <SettingsConfirm
          message={t('old.removeAsk')}
          cancelLabel={tCommon('cancel')}
          confirmLabel={tCommon('remove')}
          busy={removing.isLoading}
          onCancel={() => setAsking(false)}
          onConfirm={() => void confirm()}
        />
      ) : advice ? (
        <View style={r.wrap}>
          {rule.reason === 'same_rule_exists' ? null : <Action small accent icon={action.icon} label={action.label} onPress={action.onPress} />}
          <Action small icon="trash-can-outline" label={tCommon('remove')} onPress={() => setAsking(true)} />
        </View>
      ) : null}
    </View>
  );
}

/** One line above the list while there are old rules to look at; opens the list of them. */
export function UnconvertedRulesNotice({ budgetId, onOpenPayee }: { budgetId: string; onOpenPayee: (payeeId: string) => void }) {
  const { data } = useGetUnconvertedRulesQuery({ budgetId }, { skip: !budgetId });
  const [open, setOpen] = useState(false);
  const rules = data ?? [];
  // A rule still to be checked converts by itself: the person is told only of what is left for them.
  const waiting = rules.filter((rule) => rule.reason !== 'not_checked');
  if (waiting.length === 0 && !open) return null;
  return (
    <>
      <View style={[r.item, r.wrap, styles.notice]} accessibilityLiveRegion="polite">
        <Glyph name="alert-circle-outline" color={colors.yellow} />
        <Text style={styles.noticeText}>{t('old.notice', { count: waiting.length })}</Text>
        <Action small accent label={t('old.see')} onPress={() => setOpen(true)} />
      </View>
      {open ? (
        <Sheet title={t('old.title')} close={() => setOpen(false)}>
          <Text style={r.note}>{waiting.length > 0 ? t('old.lead') : t('old.none')}</Text>
          {waiting.map((rule) => (
            <UnconvertedRuleItem
              key={rule.rule_id}
              budgetId={budgetId}
              rule={rule}
              showPayee
              action={{
                label: t('old.open'),
                icon: 'arrow-right',
                onPress: () => {
                  setOpen(false);
                  onOpenPayee(rule.payee_id);
                },
              }}
            />
          ))}
        </Sheet>
      ) : null}
    </>
  );
}

// eslint-disable-next-line budget-i18n/no-untranslated-string -- font family names, not UI text
const mono = Platform.select({ ios: 'Menlo', android: 'monospace', default: 'ui-monospace, Menlo, monospace' });

const styles = StyleSheet.create({
  expression: { fontFamily: mono, fontSize: 12, lineHeight: 18, color: colors.text },
  reason: { color: colors.yellowPillFg, fontSize: 13, lineHeight: 18 },
  notice: { paddingVertical: 8 },
  noticeText: { color: colors.text, fontSize: 13, flexGrow: 1, flexShrink: 1, flexBasis: 200 },
});
