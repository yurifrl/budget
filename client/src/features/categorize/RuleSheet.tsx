import { useMemo, useState } from 'react';
import { Text, View, TextInput, ScrollView } from 'react-native';
import { useGetPayeesWithTransfersQuery } from '@/budget/data/api';
import { useMoneyFormat } from '@/ui/moneyFormat';
import { milliToCents } from '@/budget/data/mapping';
import { colors as c } from '@/ui/theme';
import { Glyph, r, Sheet, Action, Choice, Merchant, Segments } from '@/ui/ReviewControls';
import { commonFields, ruleConditionText, ruleOnField } from '@/domain/fieldRule';
import { FieldRuleEditor } from '@/features/field-rules';
import { useReviewPreview } from './useReviewPreview';
import { appendRule, exact, type Rule, type Payment, type Draft } from './review.logic';
import { t } from './i18n';

const MATCH_TYPES = ['is', 'starts_with', 'ends_with', 'contains', 'field'] as const;
function matchLabel(type: Rule['match_type']): string {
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

export function RuleFields({ budgetId, payeeId, rule, update }: { budgetId: string; /** The payee it is for, when there is one already. */ payeeId?: string; rule: Rule; update: (r: Rule) => void }) {
  const isField = rule.match_type === 'field';
  return (
    <View style={r.stack}>
      <View style={r.inline}>
        <View style={r.flex}>
          <Choice
            label={t('group.condition')}
            options={MATCH_TYPES.map((k) => [k, matchLabel(k)])}
            value={rule.match_type}
            pick={(k) => {
              // A text is no condition on the bank data and the other way round: crossing over starts empty.
              const crosses = isField !== (k === 'field');
              update({ ...rule, match_type: k as Rule['match_type'], condition: crosses ? '' : rule.condition });
            }}
          />
        </View>
        <Text style={r.note}>{t('group.weight')}</Text>
        <TextInput
          style={[r.input, { width: 64 }]}
          accessibilityLabel={t('group.weight')}
          selectTextOnFocus
          keyboardType="numeric"
          value={String(rule.weight ?? 0)}
          onChangeText={(v) => update({ ...rule, weight: Number(v) || 0 })}
        />
      </View>
      {isField ? (
        <FieldRuleEditor budgetId={budgetId} condition={rule.condition} tried={{ payeeId, weight: rule.weight }} onChange={(condition) => update({ ...rule, condition })} />
      ) : (
        <TextInput
          accessibilityLabel={t('group.condition')}
          placeholderTextColor={c.muted}
          placeholder={t('group.condition')}
          style={r.input}
          value={rule.condition}
          autoCapitalize="none"
          onChangeText={(condition) => update({ ...rule, condition })}
        />
      )}
    </View>
  );
}
export function RuleSheet({
  budgetId,
  source,
  current,
  include,
  baseCount,
  close,
  save,
}: {
  budgetId: string;
  source: Payment[];
  current: Draft;
  include: boolean;
  baseCount: number;
  close: () => void;
  save: (d: Draft) => void;
}) {
  const { formatMoney, formatDateShort } = useMoneyFormat();
  const { data } = useGetPayeesWithTransfersQuery({ budgetId });
  const descriptions = [...new Set(source.map((x) => x.text))];
  const [mode, setMode] = useState<'new' | 'existing'>(descriptions.length > 1 ? 'new' : 'existing');
  const [destination, change] = useState(current.name);
  const [name, rename] = useState(current.name);
  // What the bank says alike about every payment here, when one such field can be a rule.
  const common = useMemo(
    () =>
      commonFields(source.map((x) => x.bank_fields)).flatMap((known) => {
        const condition = ruleOnField(known);
        return condition === null ? [] : [{ ...known, condition }];
      }),
    [source],
  );
  const doc = descriptions.length > 1 ? common.find(({ field, value }) => field === 'document' && !value.includes('*')) : undefined;
  const [rule, update] = useState<Rule>(() =>
    doc ? { match_type: 'field', condition: doc.condition, weight: 0 } : exact(descriptions[0]),
  );
  const [field, setField] = useState<string>(doc?.field ?? '');
  const choices = (data ?? []).filter((p) => !p.transfer_account_id && p.name !== current.name);
  const target = mode === 'new' ? name : destination;
  const existing = choices.find((p) => p.name === target);
  const base: Rule[] =
    mode === 'new'
      ? []
      : target === current.name
        ? current.rules
        : (existing?.rename_rules ?? []).map((x) => ({
            match_type: x.match_type,
            condition: x.condition,
            weight: x.weight ?? 0,
          }));
  const rules = appendRule(base, rule);
  const { view, error } = useReviewPreview(budgetId, target, rules, include);
  const amount = (rows: Payment[]) => formatMoney(milliToCents(Math.abs(rows.reduce((n, row) => n + row.amount, 0))));
  return (
    <Sheet
      title={t('group.rule')}
      close={close}
      footer={
        <View style={r.inline}>
          <Action fill label={t('review.cancel')} onPress={close} />
          <Action
            fill
            active
            label={t('group.toDraft')}
            disabled={!view?.rows.length || !rule.condition.trim()}
            onPress={() => save({ name: target, rules, chosen: target === current.name ? current.chosen : undefined })}
          />
        </View>
      }
    >
      <View style={[r.item, r.selected, r.inline]}>
        <Merchant name={source[0].payee} />
        <View style={r.flex}>
          <Text style={r.sub}>
            {source.length === 1 ? source[0].text : descriptions.length > 1 ? current.name : source[0].payee}
          </Text>
          <Text style={r.note}>
            {source.length === 1
              ? formatDateShort(source[0].date) + ' · ' + source[0].account
              : t('group.payments', { count: source.length })}{' '}
            · {amount(source)}
          </Text>
        </View>
      </View>
      <Text style={r.sub}>{t('review.destination')}</Text>
      <Segments
        value={mode}
        choices={[
          ['new', t('group.newRule')],
          ['existing', t('group.append')],
        ]}
        pick={setMode}
      />
      {mode === 'new' ? (
        <TextInput style={r.input} accessibilityLabel={t('group.keep')} value={name} onChangeText={rename} />
      ) : (
        <Choice
          label={t('review.destination')}
          value={destination}
          options={[
            [current.name, current.name + ' · ' + t('review.match')],
            ...choices.map((p) => [p.name, p.name] as const),
          ]}
          pick={change}
        />
      )}
      <Text style={r.sub}>{t('review.details')}</Text>
      <Choice
        label={t('review.select')}
        value={field}
        options={[['', t('group.byText')], ...common.map((f) => [f.field, f.label + ' · ' + f.text] as const)]}
        pick={(k) => {
          setField(k);
          const f = common.find((x) => x.field === k);
          update(
            f
              ? { match_type: 'field', condition: f.condition, weight: rule.weight }
              : exact(descriptions[0]),
          );
        }}
      />
      {rule.match_type !== 'field' && descriptions.length > 1 && (
        <Choice
          value={rule.condition}
          label={t('group.byText')}
          options={descriptions.map((d) => [d, d])}
          pick={(v) => update(exact(v))}
        />
      )}
      <RuleFields
        budgetId={budgetId}
        payeeId={(data ?? []).find((p) => !p.deleted && p.name === target)?.id}
        rule={rule}
        update={(next) => {
          if (next.match_type !== 'field') setField('');
          update(next);
        }}
      />
      <View style={[r.item, { backgroundColor: '#102a29', borderColor: c.mint }]}>
        <Text style={r.sub}>{t('review.updated')}</Text>
        <ScrollView style={{ maxHeight: 140 }}>
          {rules.map((x, i) => (
            <Text key={i} style={{ color: c.mint, lineHeight: 22 }}>
              {i ? t('review.or') + '  ' : ''}
              {x.match_type === 'field' || x.match_type === 'metadata' ? t('group.field') : t('group.byText')} · {ruleConditionText(x)}
            </Text>
          ))}
        </ScrollView>
      </View>
      <View style={r.inline}>
        <Glyph name="check-circle" color={c.mint} />
        <Text style={[r.bold, r.flex]}>
          {view
            ? baseCount + ' → ' + t('group.payments', { count: view.rows.length }) + ' · ' + amount(view.rows)
            : (error ?? t('review.estimate'))}
        </Text>
      </View>
      <Text style={r.note}>{t('review.check')}</Text>
    </Sheet>
  );
}
