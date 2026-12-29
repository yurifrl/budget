import { useState } from 'react';
import { Pressable, Text, TextInput, View, StyleSheet } from 'react-native';
import { comparePayeeRules, pickRule } from '@shared/domain/payee-rule-match';
import { useGetPayeesWithTransfersQuery, useUpdatePayeeRenameRuleMutation } from '@/budget/data/api';
import type { PayeeAdminRow } from '@/budget/data/rows';
import { ruleConditionText } from '@/domain/fieldRule';
import { colors } from '@/ui/theme';
import { apiErrorMessage } from '@/platform/api/baseQuery';
import { t } from './i18n';
import { RULE_MATCH_LABEL, type SavedRule } from './renameRules.logic';

const isText = (rule: Pick<SavedRule, 'match_type'>) => rule.match_type !== 'field' && rule.match_type !== 'metadata';

export function EvaluationOrder({ budgetId, payee }: { budgetId: string; payee: PayeeAdminRow }) {
  const [open, setOpen] = useState(false);
  const [all, setAll] = useState(false);
  const [search, setSearch] = useState('');
  const [weights, setWeights] = useState<Record<string, string>>({});
  const [error, setError] = useState('');
  const [save, status] = useUpdatePayeeRenameRuleMutation();
  const { data } = useGetPayeesWithTransfersQuery({ budgetId }, { skip: !open });
  const local = payee.rename_rules ?? [];
  const candidates = (data ?? []).flatMap((p) =>
    (p.rename_rules ?? []).filter((r) => r.match_type !== 'metadata').map((r) => ({ ...r, name: p.name, weight: Number(weights[r.id] ?? r.weight ?? 0) })),
  );
  const rules = candidates
    .filter((r) => {
      if (all) return (r.name + ' ' + ruleConditionText(r)).toLowerCase().includes(search.toLowerCase());
      return (
        r.payee_id === payee.id ||
        !!pickRule([r], { text: payee.name, bank_fields: null }) ||
        (r.match_type !== 'field' &&
          local.some((x) => isText(x) && (x.condition.includes(r.condition) || r.condition.includes(x.condition))))
      );
    })
    .sort(comparePayeeRules);
  async function commit() {
    setError('');
    try {
      for (const r of candidates.filter((r) => weights[r.id] !== undefined)) {
        await save({
          budgetId,
          payeeId: r.payee_id,
          ruleId: r.id,
          rule: { weight: r.weight, condition: r.condition, match_type: r.match_type },
        }).unwrap();
      }
      setWeights({});
    } catch (err) {
      setError(apiErrorMessage(err, t('rule.undoError')));
    }
  }
  return (
    <View style={s.stack}>
      <Pressable accessibilityRole="button" accessibilityState={{ expanded: open }} onPress={() => setOpen(!open)}>
        <Text style={s.action}>
          {open ? '⌄' : '›'} {t('priority.title')}
        </Text>
      </Pressable>
      {open && (
        <>
          <Pressable onPress={() => setAll(!all)}>
            <Text style={s.action}>{all ? t('priority.related') : t('priority.all')}</Text>
          </Pressable>
          {all && (
            <TextInput
              style={s.field}
              onChangeText={setSearch}
              value={search}
              placeholder={t('screen.search')}
              placeholderTextColor={colors.muted}
            />
          )}
          {rules.map((r, i) => (
            <View key={r.id} style={s.row}>
              <Text style={s.name}>
                {i + 1}. {r.name}
                {'\n'}
                {RULE_MATCH_LABEL[r.match_type]} · {ruleConditionText(r)}
              </Text>
              <Text style={s.label}>{t('priority.weight')}</Text>
              <TextInput
                style={s.field}
                keyboardType="numbers-and-punctuation"
                accessibilityLabel={t('priority.weight') + ' ' + r.name}
                value={weights[r.id] ?? String(r.weight)}
                onChangeText={(v) => setWeights({ ...weights, [r.id]: v })}
              />
            </View>
          ))}
          {!!error && <Text style={s.label}>{error}</Text>}
          <Pressable disabled={status.isLoading || !Object.keys(weights).length} onPress={() => void commit()}>
            <Text style={s.action}>{t('priority.save')}</Text>
          </Pressable>
        </>
      )}
    </View>
  );
}
const s = StyleSheet.create({
  stack: { gap: 10 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  name: { flex: 1, color: colors.text },
  field: { color: colors.text, padding: 10, borderRadius: 8, backgroundColor: colors.bg, minWidth: 64 },
  label: { color: colors.muted },
  action: { color: colors.indigo3, fontWeight: '600', paddingVertical: 6 },
});
