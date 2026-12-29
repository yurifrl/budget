/**
 * The conditions of a field rule: one line per condition (what to compare, its value), what is wrong with them in
 * words, and the newest stored rows the rule would match. It holds no state: the condition text is the draft.
 */

import { StyleSheet, Text, TextInput, View } from 'react-native';

import { milliToCents } from '@/budget/data/mapping';
import { displaySystemName } from '@/domain/systemNames';
import { useMoneyFormat } from '@/ui/moneyFormat';
import { Action, Choice, r } from '@/ui/ReviewControls';
import { colors } from '@/ui/theme';

import {
  FIELD_LABEL,
  draftConditions,
  draftText,
  fieldChoices,
  fieldExample,
  fieldRuleProblem,
  freeFields,
  isFilledIn,
  withField,
  type DraftCondition,
} from '@/domain/fieldRule';
import { t } from './i18n';
import { useFieldRuleMatches, type MatchesView, type TriedRule } from './useFieldRuleMatches';

export function FieldRuleEditor({
  budgetId,
  condition,
  tried = {},
  onChange,
  disabled,
}: {
  budgetId: string;
  /** Whose rule it is, for the warning about the rows it takes from others. */
  tried?: TriedRule;
  /** The rule's condition text; empty for a new rule. */
  condition: string;
  onChange: (condition: string) => void;
  disabled?: boolean;
}) {
  const lines = draftConditions(condition);
  const view = useFieldRuleMatches(budgetId, condition, tried);
  const change = (next: DraftCondition[]) => onChange(draftText(next));
  const replace = (index: number, line: DraftCondition) => change(lines.map((old, i) => (i === index ? line : old)));
  const free = freeFields(lines);
  const problem = isFilledIn(condition) ? fieldRuleProblem(condition) : null;
  return (
    <View style={r.stack}>
      {lines.map((line, index) => (
        <ConditionLine
          key={line.field}
          line={line}
          fields={freeFields(lines, line.field)}
          disabled={disabled}
          onChange={(next) => replace(index, next)}
          onRemove={lines.length > 1 ? () => change(lines.filter((_, i) => i !== index)) : undefined}
        />
      ))}
      {problem ? (
        <Text style={styles.problem} accessibilityRole="alert">
          {problem}
        </Text>
      ) : null}
      <View style={r.wrap}>
        {free.length > 0 ? (
          <Action
            small
            accent
            icon="plus"
            label={t('editor.add')}
            disabled={disabled}
            onPress={() => change([...lines, withField({ field: free[0]!, value: '' }, free[0]!)])}
          />
        ) : null}
        {lines.some(({ field }) => field === 'document' || field === 'account_number' || field === 'merchant_document') ? (
          <Text style={r.note}>{t('editor.hidden')}</Text>
        ) : null}
      </View>
      <Matches view={view} />
    </View>
  );
}

function ConditionLine({
  line,
  fields,
  disabled,
  onChange,
  onRemove,
}: {
  line: DraftCondition;
  fields: DraftCondition['field'][];
  disabled?: boolean;
  onChange: (line: DraftCondition) => void;
  onRemove?: () => void;
}) {
  const choices = fieldChoices(line.field);
  return (
    <View style={r.inline}>
      <View style={styles.line}>
        <View style={styles.part}>
          <Choice
            label={t('editor.field')}
            value={line.field}
            options={fields.map((field) => [field, FIELD_LABEL[field]])}
            pick={(field) => onChange(withField(line, field as DraftCondition['field']))}
          />
        </View>
        <View style={styles.part}>
          {choices ? (
            <Choice label={t('editor.pick')} value={line.value} options={choices} pick={(value) => onChange({ ...line, value })} />
          ) : (
            <TextInput
              style={r.input}
              accessibilityLabel={`${t('editor.value')} ${FIELD_LABEL[line.field]}`}
              placeholder={fieldExample(line.field)}
              placeholderTextColor={colors.muted}
              autoCapitalize="none"
              autoCorrect={false}
              spellCheck={false}
              editable={!disabled}
              value={line.value}
              onChangeText={(value) => onChange({ ...line, value })}
            />
          )}
        </View>
      </View>
      {onRemove ? <Action small icon="close" iconOnly label={t('editor.remove')} disabled={disabled} onPress={onRemove} /> : null}
    </View>
  );
}

/** Payees named in the warning; the rest are one line. */
const MAX_TAKES = 5;

function Matches({ view }: { view: MatchesView }) {
  const { formatMoney, formatDateShort } = useMoneyFormat();
  if (view.state === 'none') return null;
  if (view.state === 'loading') return <Text style={r.note}>{t('preview.loading')}</Text>;
  if (view.state === 'failed') return <Text style={styles.problem}>{view.message}</Text>;
  const { count, sample, takes = [] } = view.matches;
  const others = takes.slice(MAX_TAKES).reduce((sum, taken) => sum + taken.count, 0);
  if (count === 0) return <Text style={r.note}>{t('preview.none')}</Text>;
  return (
    <View style={[r.item, styles.matches]} accessibilityLiveRegion="polite">
      <Text style={r.bold}>{t('preview.count', { count })}</Text>
      {takes.length > 0 ? (
        <View style={styles.takes} accessibilityRole="alert">
          <Text style={styles.takesTitle}>{t('preview.takes')}</Text>
          {takes.slice(0, MAX_TAKES).map((taken) => (
            <Text key={taken.payee_id} style={styles.takesText}>
              {t('preview.takesFrom', { count: taken.count, name: displaySystemName(taken.payee_name) })}
            </Text>
          ))}
          {others > 0 ? <Text style={styles.takesText}>{t('preview.takesOthers', { count: others })}</Text> : null}
          <Text style={styles.takesText}>{t('preview.takesHint')}</Text>
        </View>
      ) : null}
      {count > sample.length ? <Text style={r.note}>{t('preview.newest', { count: sample.length })}</Text> : null}
      {sample.map((row) => (
        <View key={row.id} style={[r.inline, styles.match]}>
          <View style={r.flex}>
            <Text style={styles.text} numberOfLines={1}>
              {row.bank_text ?? row.payee_name ?? row.account_name}
            </Text>
            <Text style={styles.sub} numberOfLines={1}>
              {formatDateShort(row.date.slice(0, 10))} · {row.account_name}
              {row.payee_name && row.payee_name !== row.bank_text ? ` · ${t('preview.payee', { name: row.payee_name })}` : ''}
            </Text>
          </View>
          <Text style={[styles.text, styles.amount]}>{formatMoney(milliToCents(row.amount))}</Text>
        </View>
      ))}
      <Text style={styles.sub}>{t('preview.others')}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  line: { flex: 1, minWidth: 0, flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  part: { flexGrow: 1, flexBasis: 165, minWidth: 0 },
  problem: { color: colors.redFg, fontSize: 12, lineHeight: 17 },
  matches: { padding: 11, gap: 6 },
  takes: { borderLeftWidth: 3, borderLeftColor: colors.yellow, paddingLeft: 9, gap: 3 },
  takesTitle: { color: colors.yellowPillFg, fontSize: 13, fontWeight: '700' },
  takesText: { color: colors.text, fontSize: 13, lineHeight: 18 },
  match: { borderTopWidth: 1, borderTopColor: colors.border2, paddingTop: 6 },
  text: { color: colors.text, fontSize: 13 },
  amount: { fontWeight: '700', fontVariant: ['tabular-nums'] },
  sub: { color: colors.muted, fontSize: 11 },
});
