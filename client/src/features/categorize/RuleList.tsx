import { useState } from 'react';
import { Text, View } from 'react-native';
import { ruleConditionText } from '@/domain/fieldRule';
import { Action, r } from '@/ui/ReviewControls';
import { t } from './i18n';
import type { Rule } from './review.logic';

const SHOWN = 6;

export function matchLabel(type: Rule['match_type']): string {
  switch (type) {
    case 'is':
      return t('group.is');
    case 'starts_with':
      return t('group.startsWith');
    case 'ends_with':
      return t('group.endsWith');
    case 'contains':
      return t('group.contains');
    default:
      return t('group.field');
  }
}

/** The matching rules a payee carries, read only. */
export function RuleList({ rules }: { rules: Rule[] }) {
  const [all, showAll] = useState(false);
  return (
    <View>
      {rules.slice(0, all ? undefined : SHOWN).map((rule, i) => (
        <View key={i} style={[r.inline, i > 0 && r.line, { paddingVertical: 6 }]}>
          <Text style={[r.note, r.flex]}>
            {matchLabel(rule.match_type)} <Text style={r.bold}>{ruleConditionText(rule)}</Text>
          </Text>
          {!!rule.weight && <Text style={r.note}>{t('batch.ruleWeight', { weight: rule.weight })}</Text>}
        </View>
      ))}
      {!all && rules.length > SHOWN && (
        <Action small label={t('group.more') + ' · ' + (rules.length - SHOWN)} onPress={() => showAll(true)} />
      )}
    </View>
  );
}
