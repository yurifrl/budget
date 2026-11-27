/** Plan grid: one category group's header row (collapse toggle, owners, ＋ / ⋯, roll-up totals). */
import { Pressable, Text, TextInput, View } from 'react-native';

import { AvatarStack } from '@/ui/avatar/AvatarStack';

import { groupAccountTag } from '@/domain/accountFilter';
import {
  categoriesForPerson,
  distinctOwners,
  PERSON_ALL,
  personFor,
  personLabel,
  rollupForPerson,
  sumActivityFor,
  toAvatarPerson,
  type Person,
} from '@/domain/people';
import { displaySystemName } from '@/domain/systemNames';
import type { Category, CategoryGroup } from '@/domain/types';
import { sumFigures } from '@/domain/zeroSum';
import { useMoneyFormat } from '@/ui/moneyFormat';

import { PlanTotalsCells } from './PlanRowCells';
import { t } from './i18n';
import { colors } from '@/ui/theme';
import { styles } from './styles';
import type { PlanGrid } from './types';

export function PlanGroupHeader({
  grid,
  group,
  /** The categories this header sits over: the section's own rows, before the person filter. */
  categories,
}: {
  grid: PlanGrid;
  group: CategoryGroup;
  categories: readonly Category[];
}) {
  const { budget, bm, byPerson, account, menus, add, groups, anchorAt } = grid;
  const { formatMoney } = useMoneyFormat();
  const archived = grid.mode === 'archived';
  // The header sums the rows the grid lists under it — never a second reading
  // of the group (parity §2, budget-vyk0). Both screens feed it their section's
  // own categories, so a header and its rows always total the same money.
  const counted = categoriesForPerson(categories, byPerson.person);
  const roll =
    byPerson.person === PERSON_ALL
      ? sumFigures(bm, counted.map((c) => c.id))
      : rollupForPerson(bm, categories, byPerson.person, null);
  const groupOwners = distinctOwners(counted)
    .map((id) => personFor(byPerson.people, id))
    .filter((p): p is Person => p !== null);
  const isCollapsed = !!groups.collapsed[group.id];
  const tag = groupAccountTag(account, budget, group);
  return (
    <View style={styles.groupRow}>
      {menus.rename?.kind === 'group' && menus.rename.id === group.id ? (
        <TextInput
          value={menus.draftName}
          onChangeText={menus.setDraftName}
          onSubmitEditing={menus.commitRename}
          onBlur={menus.commitRename}
          autoFocus
          style={styles.renameInput}
          accessibilityLabel={t('group.renameLabel')}
        />
      ) : (
        <Pressable
          style={{ flexDirection: 'row', alignItems: 'center', flex: 1 }}
          onPress={() => groups.toggleGroupCollapsed(group.id)}
          accessibilityLabel={t('group.toggleLabel', { name: displaySystemName(group.name) })}>
          <Text style={styles.groupName}>
            {isCollapsed ? '▸' : '⌄'} {displaySystemName(group.name)}
          </Text>
          {groupOwners.length > 0 ? (
            <View
              style={{ marginLeft: 8 }}
              accessible
              accessibilityLabel={t('group.ownersLabel', { names: groupOwners.map(personLabel).join(', ') })}>
              <AvatarStack people={groupOwners.map(toAvatarPerson)} max={3} size={16} ring={colors.bg} />
            </View>
          ) : null}
          {/* The group's own label: solid, because every row under it inherits it. */}
          {tag ? (
            <View
              style={{ marginLeft: 8 }}
              accessible
              accessibilityLabel={t('group.accountLabel', { name: tag.account.name })}>
              <View style={styles.accountTag}>
                <Text style={styles.accountTagText} numberOfLines={1}>
                  {tag.account.name}
                </Text>
              </View>
            </View>
          ) : null}
        </Pressable>
      )}
      <View style={{ flexDirection: 'row', alignItems: 'center' }}>
        {archived ? null : (
          <Pressable
            style={styles.rowMenuBtn}
            accessibilityLabel={t('group.addCategoryLabel', { name: displaySystemName(group.name) })}
            onPress={() => add.openAddCategory(group.id)}>
            <Text style={styles.rowMenuText}>＋</Text>
          </Pressable>
        )}
        <Pressable
          style={styles.rowMenuBtn}
          accessibilityLabel={t('group.optionsLabel', { name: displaySystemName(group.name) })}
          onPress={(e) => {
            const px = e.nativeEvent.pageX;
            const py = e.nativeEvent.pageY;
            anchorAt(px, py, (x, y) =>
              menus.setMenu({ id: group.id, kind: 'group', x, y }));
          }}>
          <Text style={styles.rowMenuText}>⋯</Text>
        </Pressable>
        <PlanTotalsCells
          grid={grid}
          textStyle={styles.groupTotal}
          assigned={formatMoney(roll.assigned)}
          activity={formatMoney(sumActivityFor(bm, categories, byPerson.activity))}
          available={formatMoney(roll.available)}
        />
      </View>
    </View>
  );
}
