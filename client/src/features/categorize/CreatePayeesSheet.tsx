import { useState } from 'react';
import { Text, TextInput, View } from 'react-native';
import type { MergeItem } from '@shared/contracts/categorize';
import { Action, Choice, Glyph, Sheet, r } from '@/ui/ReviewControls';
import { colors } from '@/ui/theme';
import { t } from './i18n';
import { ConfidencePercent, PayeeDot } from './CategorizeBits';
import { RuleList } from './RuleList';
import { useReviewPreview } from './useReviewPreview';
import type { LeftOut, PayeeCreation } from './create.logic';
import type { Queue } from './review.logic';

/** The two screens confirm the same independent payees and keep the exact
 * reviewed rules and weights. A single one can also be renamed or resolve a
 * conflict. The directory only confirms merges, so it asks for that wording. */
export function CreatePayeesSheet({
  merging = false,
  budgetId,
  entries,
  leftOut,
  error: failure,
  categories,
  busy,
  close,
  confirm,
}: {
  merging?: boolean;
  budgetId: string;
  entries: PayeeCreation[];
  /** Selected payees that will not be sent, and why. */
  leftOut?: LeftOut;
  /** Why the last attempt failed. The sheet stays open for another one. */
  error?: string;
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
        {
          ...single,
          name: draft.name,
          revision: view.revision,
          resolve_default: conflict ? choice : undefined,
          // Once the check is on, a name typed here has to be free too.
          unique_name: single.unique_name === undefined ? undefined : single.unique_name || draft.name !== single.name,
        },
      ]);
    } else if (!single) confirm(entries.map(({ item }) => item));
  };
  return (
    <Sheet
      title={t(merging ? 'group.merge' : 'batch.createTitle')}
      close={close}
      footer={
        <View style={r.inline}>
          <Action fill label={t('review.cancel')} onPress={close} />
          <Action
            fill
            icon={merging ? 'call-merge' : 'plus'}
            active
            label={t(merging ? 'batch.merge' : 'batch.create') + (single ? '' : ' · ' + entries.length)}
            disabled={busy || !entries.length || !ready}
            onPress={apply}
          />
        </View>
      }
    >
      <Text style={r.note}>{t(!single ? 'batch.explain' : single.members.length > 1 ? 'batch.single' : 'batch.one')}</Text>
      {!!failure && (
        <Text accessibilityRole="alert" style={{ color: colors.yellow }}>
          {failure}
        </Text>
      )}
      {leftOut && <LeftOutNotes {...leftOut} />}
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
      {entries.map(({ item, count, confidence, joins }) => (
        <View style={r.item} key={item.name}>
          <View style={r.inline}>
            <PayeeDot name={item.name} />
            <Text style={[r.bold, r.flex]}>{single ? name : item.name}</Text>
            {item.source === 'jev' && <Glyph name="creation" color={colors.violetLight} />}
            {item.source === 'jev' && <Text style={r.note}>{t('source.mergeJev')}</Text>}
            {confidence != null && <ConfidencePercent confidence={confidence} />}
          </View>
          {joins && (!single || name.trim() === joins) && (
            <View style={r.inline}>
              <Glyph name="account-arrow-right-outline" color={colors.mint} />
              <Text style={[r.bold, r.flex, { color: colors.mint }]}>{t('batch.joins', { name: joins })}</Text>
            </View>
          )}
          {item.members.length > 1 && <Text style={r.note}>{item.members.join(' · ')}</Text>}
          <Text style={r.bold}>{t('group.payments', { count: view?.rows.length ?? count })}</Text>
          <RuleList rules={item.rules} />
        </View>
      ))}
    </Sheet>
  );
}

function LeftOutNotes({ created, invalid, duplicate, conflict }: LeftOut) {
  const notes = [
    created && t('batch.createSkipped', { count: created }),
    invalid && t('batch.createInvalid', { count: invalid }),
    duplicate.length && t('batch.createDuplicate', { names: duplicate.join(', ') }),
    conflict.length && t('batch.createConflict', { names: conflict.join(', ') }),
  ];
  return notes.map(
    (note, i) =>
      !!note && (
        <Text key={i} style={{ color: colors.yellow }}>
          {note}
        </Text>
      ),
  );
}
