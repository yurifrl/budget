import { useMemo, useState } from 'react';
import { Text, View, TextInput, ScrollView } from 'react-native';
import { payeeRuleMatchTypes } from '@shared/domain/payee-rule-match';
import { useGetPayeesWithTransfersQuery } from '@/budget/data/api';
import { useMoneyFormat } from '@/ui/moneyFormat';
import { milliToCents } from '@/budget/data/mapping';
import { colors as c } from '@/ui/theme';
import { Glyph, r, Sheet, Action, Choice, Merchant, Segments } from '@/ui/ReviewControls';
import { useReviewPreview } from './useReviewPreview';
import { appendRule, exact, metadataFields, type Rule, type Payment, type Draft } from './review.logic';
import { t } from './i18n';
export function RuleFields({ rule, update }: { rule: Rule; update: (r: Rule) => void }) {
  const labels = {
    is: t('group.is'),
    starts_with: t('group.startsWith'),
    ends_with: t('group.endsWith'),
    contains: t('group.contains'),
    metadata: t('group.metadata'),
  };
  return (
    <View style={r.stack}>
      <View style={r.inline}>
        <View style={r.flex}>
          <Choice
            label={t('group.condition')}
            options={payeeRuleMatchTypes.map((k) => [k, labels[k]])}
            value={rule.match_type}
            pick={(k) => update({ ...rule, match_type: k as Rule['match_type'] })}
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
      <TextInput
        accessibilityLabel={t('group.condition')}
        placeholderTextColor={c.muted}
        placeholder={t('group.condition')}
        multiline={rule.match_type === 'metadata'}
        style={r.input}
        value={rule.condition}
        autoCapitalize="none"
        onChangeText={(condition) => update({ ...rule, condition })}
      />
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
  const common = useMemo(() => {
    const details = source.map((x) => metadataFields(x.metadata));
    return (details[0] ?? []).filter((f) =>
      details.every((fs) => fs.some((x) => x.path === f.path && x.literal === f.literal)),
    );
  }, [source]);
  const doc =
    descriptions.length > 1
      ? common.find(
          (f) =>
            /^\.paymentData\.(receiver|payer)\.documentNumber\.value$/.test(f.path) && /^"\d{11,14}"$/.test(f.literal),
        )
      : undefined;
  const [rule, update] = useState<Rule>(() =>
    doc ? { match_type: 'metadata', condition: doc.path + ' == ' + doc.literal, weight: 0 } : exact(descriptions[0]),
  );
  const [field, setField] = useState(doc?.path ?? '');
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
        options={[['', t('group.byText')], ...common.map((f) => [f.path, f.path + ' · ' + f.literal] as const)]}
        pick={(k) => {
          setField(k);
          const f = common.find((x) => x.path === k);
          update(
            f
              ? { match_type: 'metadata', condition: k + ' == ' + f.literal, weight: rule.weight }
              : exact(descriptions[0]),
          );
        }}
      />
      {!field && descriptions.length > 1 && (
        <Choice
          value={rule.condition}
          label={t('group.byText')}
          options={descriptions.map((d) => [d, d])}
          pick={(v) => update(exact(v))}
        />
      )}
      <RuleFields rule={rule} update={update} />
      <View style={[r.item, { backgroundColor: '#102a29', borderColor: c.mint }]}>
        <Text style={r.sub}>{t('review.updated')}</Text>
        <ScrollView style={{ maxHeight: 140 }}>
          {rules.map((x, i) => (
            <Text key={i} style={{ color: c.mint, lineHeight: 22 }}>
              {i ? t('review.or') + '  ' : ''}
              {x.match_type === 'metadata' ? t('group.metadata') : t('group.byText')} · {x.condition}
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
