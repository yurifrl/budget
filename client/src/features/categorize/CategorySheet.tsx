import { useState } from 'react';
import { Text, TextInput, Pressable } from 'react-native';
import { usePayeeGroupsQuery, useAddCategoryMutation } from '@/budget/data/api';
import { isPickableGroup } from '@/domain/pickable';
import { useBudgetModel } from '@/state/useBudgetModel';
import { colors as c } from '@/ui/theme';
import { Action, Choice, Merchant, Sheet, r } from '@/ui/ReviewControls';
import { apiErrorMessage } from '@/platform/api/baseQuery';
import { t } from './i18n';

export function CategorySheet({
  budgetId,
  close,
  pick,
}: {
  budgetId: string;
  close: () => void;
  pick: (id: string) => void;
}) {
  const { data, refetch } = usePayeeGroupsQuery({ budgetId });
  const { budget } = useBudgetModel();
  const groups = budget?.groups.filter(isPickableGroup) ?? [];
  const [search, filter] = useState(''),
    [create, toggle] = useState(false),
    [group, change] = useState(groups[0]?.id ?? '');
  const [add, status] = useAddCategoryMutation();
  const [error, report] = useState('');
  return (
    <Sheet title={create ? t('review.create') : t('group.category')} close={close}>
      <TextInput
        style={r.input}
        placeholderTextColor={c.muted}
        placeholder={t('group.category')}
        value={search}
        onChangeText={filter}
      />
      {create ? (
        <>
          <Choice label={t('review.history')} value={group} options={groups.map((g) => [g.id, g.name])} pick={change} />
          {error && <Text style={{ color: c.redFg }}>{error}</Text>}
          <Action
            active
            label={t('review.save')}
            disabled={!group || !search.trim() || status.isLoading}
            onPress={() =>
              void add({
                budgetId,
                groupId: group,
                name: search.trim(),
                sortOrder: groups.find((g) => g.id === group)?.categoryIds.length ?? 0,
              })
                .unwrap()
                .then(
                  (result) => {
                    void refetch();
                    pick(result.id);
                  },
                  (e) => report(apiErrorMessage(e, t('group.failed'))),
                )
            }
          />
        </>
      ) : (
        <>
          <Action accent icon="plus" label={t('review.create')} onPress={() => toggle(true)} />
          {data?.categories
            .filter((x) => x.label.toLowerCase().includes(search.toLowerCase()))
            .map((x) => (
              <Pressable accessibilityRole="button" key={x.id} style={[r.item, r.inline]} onPress={() => pick(x.id)}>
                <Merchant name={x.label} size={19} />
                <Text style={[r.bold, r.flex]}>{x.label}</Text>
              </Pressable>
            ))}
        </>
      )}
    </Sheet>
  );
}
