import { useState } from 'react';
import { Text, TextInput, View } from 'react-native';
import type { MergeItem } from '@shared/contracts/categorize';
import { Action, Choice, Glyph, Sheet, r } from '@/ui/ReviewControls';
import { ruleConditionText } from '@/domain/fieldRule';
import { colors } from '@/ui/theme';
import { t } from './i18n';
import { ConfidencePercent, PayeeDot } from './CategorizeBits';
import { useReviewPreview } from './useReviewPreview';
import type { Queue } from './review.logic';

export type Consolidation = { item: MergeItem; count: number; confidence?: number };

/** The two screens confirm the same independent proposals and keep the exact
 * reviewed rules and weights. A single proposal can also resolve a conflict. */
export function ConsolidationSheet({
  budgetId,
  entries,
  categories,
  busy,
  close,
  confirm,
}: {
  budgetId: string;
  entries: Consolidation[];
  categories: Queue['categories'];
  busy: boolean;
  close: () => void;
  confirm: (items: MergeItem[]) => void;
}) {
  const single = entries.length === 1 ? entries[0].item : undefined;
  const [name, rename] = useState(single?.name ?? '');
  const [choice, pick] = useState('');
  const { view, draft, error } = useReviewPreview(
    budgetId,
    name,
    single?.rules ?? [],
    !!single?.include_categorized,
    single?.payee_names,
  );
  const matched = new Set(view?.rows.map((p) => p.payee));
  const stale = !!(
    single &&
    view &&
    (matched.size !== single.members.length || single.members.some((m) => !matched.has(m)))
  );
  const defaults = view?.defaults ?? [];
  const conflict = defaults.length > 1;
  const ready = !single || (!!view && !stale && (!conflict || defaults.includes(choice)));
  const apply = () => {
    if (!ready) return;
    if (single && draft && view) {
      confirm([
        { ...single, name: draft.name, revision: view.revision, resolve_default: conflict ? choice : undefined },
      ]);
    } else if (!single) confirm(entries.map(({ item }) => item));
  };
  return (
    <Sheet
      title={t('group.merge')}
      close={close}
      footer={
        <View style={r.inline}>
          <Action fill label={t('review.cancel')} onPress={close} />
          <Action
            fill
            icon="call-merge"
            active
            label={t('batch.merge') + ' · ' + (single?.members.length ?? entries.length)}
            disabled={busy || !entries.length || !ready}
            onPress={apply}
          />
        </View>
      }
    >
      <Text style={r.note}>{single ? t('batch.single') : t('batch.explain')}</Text>
      {single && (
        <>
          <Text style={r.bold}>{t('group.keep')}</Text>
          <TextInput style={r.input} accessibilityLabel={t('group.keep')} value={name} onChangeText={rename} />
          {conflict && (
            <>
              <Text style={{ color: colors.yellow }}>{t('group.conflict')}</Text>
              <Choice
                label={t('group.category')}
                value={choice}
                pick={pick}
                options={categories.filter((c) => defaults.includes(c.id)).map((c) => [c.id, c.label])}
              />
            </>
          )}
          {(!view || stale) && <Text style={r.note}>{stale ? t('batch.stale') : (error ?? t('group.loading'))}</Text>}
        </>
      )}
      {entries.map(({ item, count, confidence }) => (
        <View style={r.item} key={item.name}>
          <View style={r.inline}>
            <PayeeDot name={item.name} />
            <Text style={[r.bold, r.flex]}>{single ? name : item.name}</Text>
            {item.source === 'jev' && <Glyph name="creation" color={colors.violetLight} />}
            <Text style={r.note}>{item.source === 'jev' ? t('review.jev') : t('batch.manual')}</Text>
            {confidence != null && <ConfidencePercent confidence={confidence} />}
          </View>
          <Text style={r.note}>{item.members.join(' · ')}</Text>
          <Text style={r.bold}>{t('group.payments', { count: view?.rows.length ?? count })}</Text>
          {single &&
            item.rules.map((rule, i) => (
              <View key={i} style={[r.inline, r.line, { paddingTop: 7 }]}>
                <Text style={[r.note, r.flex]}>{ruleConditionText(rule)}</Text>
                <Text style={r.note}>{t('batch.ruleWeight', { weight: rule.weight ?? 0 })}</Text>
              </View>
            ))}
        </View>
      ))}
    </Sheet>
  );
}
