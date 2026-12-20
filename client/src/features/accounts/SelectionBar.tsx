/**
 * Selection action bar — the floating indigo pill at the bottom of the
 * transaction register (YNAB reference): close ×, "N Transactions" count,
 * Categorize / Flag, and More — the full multi-row action menu (Mark as
 * Cleared/Uncleared, Match, Unmatch, Duplicate, Memo, Move to Account,
 * Export N Transactions, Delete) with YNAB's keycap hints. Categorize, Flag
 * and More open Modal-anchored popovers using the same scrim-dropdown recipe
 * as AccountsToolbar. Actions apply to every selected transaction via the
 * parent's callbacks; the parent owns selection state and mutations.
 */

import { useMemo, useRef, useState } from 'react';
import {
  Dimensions,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  type ViewInstance,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';

import { pickableCategories } from '@/domain/pickable';
import type { Category, CategoryGroup, FlagColor } from '@/domain/types';
import { displayFlagLabel } from '@/domain/flagLabels';
import { SelectionPill, SelectionPillButton, SelectionPillDivider } from '@/ui/SelectionPill';
import { FLAG_COLORS, colors } from '@/ui/theme';
import { useFlagLabels } from '@/state/useDisplayPrefs';
import { tCommon } from '@shared/i18n/common';
import { t } from './i18n';
import { displaySystemName } from '@/domain/systemNames';
import {
  bulkPayeeMenu,
  bulkPayeeOptions,
  type BulkPayeeEdit,
  type BulkPayeeSource,
} from './selectionPayees.logic';

const MENU_W = 252;
const MENU_H = 340;

type MenuPanel = 'payee' | 'categorize' | 'flag' | 'more' | 'more-move';

export interface SelectionBarProps {
  count: number;
  /** GET /payees rows; the menu filters to visible, non-transfer payees. */
  payees: readonly BulkPayeeSource[];
  categories: Category[];
  groups: CategoryGroup[];
  onPayee: (edit: BulkPayeeEdit) => void;
  onCategorize: (categoryId: string | null) => void;
  onFlag: (flag: FlagColor | null) => void;
  /** Mark-as item in the More menu; direction follows the selection state. */
  onCleared: (cleared: 'cleared' | 'uncleared' | 'reconciled') => void;
  /** True when nothing selected is uncleared — swaps the Mark-as label. */
  allCleared: boolean;
  canMatch: boolean;
  hasMatched: boolean;
  onMatch: () => void;
  onUnmatch: () => void;
  onDuplicate: () => void;
  onMemo: () => void;
  onExport: () => void;
  onDelete: () => void;
  /** Move targets; a target is disabled when every selected txn already sits there. */
  moveTargets: { id: string; name: string; disabled: boolean }[];
  onMoveTo: (accountId: string) => void;
  onClose: () => void;
}

export function SelectionBar({
  count,
  payees,
  categories,
  groups,
  onPayee,
  onCategorize,
  onFlag,
  onCleared,
  allCleared,
  canMatch,
  hasMatched,
  onMatch,
  onUnmatch,
  onDuplicate,
  onMemo,
  onExport,
  onDelete,
  moveTargets,
  onMoveTo,
  onClose,
}: SelectionBarProps) {
  const [menu, setMenu] = useState<MenuPanel | null>(null);
  const [payeeQuery, setPayeeQuery] = useState('');
  const [anchor, setAnchor] = useState<{ x: number; y: number } | null>(null);
  const payeeRef = useRef<ViewInstance>(null);
  const catRef = useRef<ViewInstance>(null);
  const flagRef = useRef<ViewInstance>(null);
  const moreRef = useRef<ViewInstance>(null);
  // Edit Flags labels from the Settings panel; falls back to color names.
  const flagLabels = useFlagLabels();

  const openMenu = (which: MenuPanel, ref: ViewInstance | null) => {
    if (which === 'payee') setPayeeQuery('');
    ref?.measureInWindow((x, y) => {
      // Anchor above the bar button; clamp left so the popover stays onscreen.
      const winW = Dimensions.get('window').width;
      setAnchor({ x: Math.min(Math.max(x - 12, 8), Math.max(winW - MENU_W - 8, 8)), y });
      setMenu(which);
    });
  };

  const closeMenu = () => setMenu(null);
  // Credit Card Payments and the app's internal categories are never offered.
  const pickable = useMemo(() => pickableCategories(categories, groups), [categories, groups]);
  const payeeOptions = useMemo(() => bulkPayeeOptions(payees), [payees]);
  const payeeMenu = useMemo(() => bulkPayeeMenu(payeeOptions, payeeQuery), [payeeOptions, payeeQuery]);
  const createPayeeName = payeeMenu.createName;

  return (
    <>
      {menu && anchor ? (
        <Modal transparent animationType="fade" onRequestClose={closeMenu}>
          <Pressable
            style={styles.scrim}
            accessibilityLabel={t('selection.closeMenu')}
            onPress={closeMenu}>
            <Pressable
              onPress={(e) => e.stopPropagation()}
              style={[
                styles.menu,
                { left: anchor.x, bottom: Dimensions.get('window').height - anchor.y + 6 },
              ]}>
              {menu === 'payee' ? (
                <>
                  <TextInput
                    style={styles.search}
                    value={payeeQuery}
                    onChangeText={setPayeeQuery}
                    placeholder={t('selection.payeeSearch')}
                    placeholderTextColor={colors.faint}
                    autoFocus
                    accessibilityLabel={t('selection.payeeSearch')}
                  />
                  <ScrollView
                    style={{ flexGrow: 0 }}
                    keyboardShouldPersistTaps="handled"
                    contentContainerStyle={{ paddingBottom: 4 }}>
                    {payeeQuery.trim() === '' ? (
                      <>
                        <Pressable
                          style={({ pressed }) => [styles.menuItem, pressed && styles.menuItemPressed]}
                          onPress={() => {
                            onPayee({ kind: 'none' });
                            closeMenu();
                          }}>
                          <Text style={styles.menuItemText}>{t('register.noPayee')}</Text>
                        </Pressable>
                        <View style={styles.menuDivider} />
                      </>
                    ) : null}
                    {createPayeeName ? (
                      <Pressable
                        style={({ pressed }) => [styles.menuItem, pressed && styles.menuItemPressed]}
                        onPress={() => {
                          onPayee({ kind: 'name', name: createPayeeName });
                          closeMenu();
                        }}>
                        <Text style={[styles.menuItemText, styles.menuItemCreate]}>
                          {t('selection.createPayee', { name: createPayeeName })}
                        </Text>
                      </Pressable>
                    ) : null}
                    {payeeMenu.items.map((p) => (
                      <Pressable
                        key={p.id}
                        style={({ pressed }) => [styles.menuItem, pressed && styles.menuItemPressed]}
                        onPress={() => {
                          onPayee({ kind: 'id', id: p.id });
                          closeMenu();
                        }}>
                        <Text style={styles.menuItemText}>{p.label}</Text>
                      </Pressable>
                    ))}
                  </ScrollView>
                </>
              ) : menu === 'categorize' ? (
                <ScrollView
                  style={{ flexGrow: 0 }}
                  contentContainerStyle={{ paddingBottom: 4 }}>
                  <Pressable
                    style={({ pressed }) => [styles.menuItem, pressed && styles.menuItemPressed]}
                    onPress={() => {
                      onCategorize(null);
                      closeMenu();
                    }}>
                    <Text style={styles.menuItemText}>{t('selection.readyToAssign')}</Text>
                  </Pressable>
                  {groups.map((g) => {
                    const groupCats = pickable.filter((c) => c.groupId === g.id && !c.hidden);
                    if (groupCats.length === 0) return null;
                    return (
                      <View key={g.id}>
                        <Text style={styles.menuGroup}>{displaySystemName(g.name)}</Text>
                        {groupCats.map((c) => (
                          <Pressable
                            key={c.id}
                            style={({ pressed }) => [styles.menuItem, pressed && styles.menuItemPressed]}
                            onPress={() => {
                              onCategorize(c.id);
                              closeMenu();
                            }}>
                            <Text style={styles.menuItemText}>{c.name}</Text>
                          </Pressable>
                        ))}
                      </View>
                    );
                  })}
                </ScrollView>
              ) : menu === 'flag' ? (
                <>
                  <Pressable
                    style={({ pressed }) => [styles.menuItem, pressed && styles.menuItemPressed]}
                    onPress={() => {
                      onFlag(null);
                      closeMenu();
                    }}>
                    <Text style={styles.menuItemText}>{t('selection.noFlag')}</Text>
                  </Pressable>
                  {FLAG_COLORS.map((f) => (
                    <Pressable
                      key={f.key}
                      style={({ pressed }) => [styles.menuItem, pressed && styles.menuItemPressed]}
                      onPress={() => {
                        onFlag(f.key);
                        closeMenu();
                      }}>
                      <View style={[styles.menuDot, { backgroundColor: f.hex }]} />
                      <Text style={styles.menuItemText}>{displayFlagLabel(flagLabels, f.key)}</Text>
                    </Pressable>
                  ))}
                </>
              ) : menu === 'more-move' ? (
                <>
                  <Pressable
                    style={({ pressed }) => [styles.menuItem, pressed && styles.menuItemPressed]}
                    onPress={() => setMenu('more')}>
                    <Ionicons name="chevron-back" size={14} color={colors.muted} />
                    <Text style={styles.menuItemText}>{t('selection.moveToAccount')}</Text>
                  </Pressable>
                  <ScrollView style={{ flexGrow: 0 }} contentContainerStyle={{ paddingBottom: 4 }}>
                    {moveTargets.length === 0 ? (
                      <Text style={styles.menuEmpty}>{t('selection.noOtherAccounts')}</Text>
                    ) : null}
                    {moveTargets.map((a) => (
                      <Pressable
                        key={a.id}
                        style={({ pressed }) => [
                          styles.menuItem,
                          a.disabled && styles.menuItemDisabled,
                          pressed && !a.disabled && styles.menuItemPressed,
                        ]}
                        disabled={a.disabled}
                        onPress={() => {
                          onMoveTo(a.id);
                          closeMenu();
                        }}>
                        <Text style={styles.menuItemText}>{a.name}</Text>
                      </Pressable>
                    ))}
                  </ScrollView>
                </>
              ) : (
                <>
                  <Pressable
                    style={({ pressed }) => [styles.menuItem, pressed && styles.menuItemPressed]}
                    onPress={() => {
                      onCleared(allCleared ? 'uncleared' : 'cleared');
                      closeMenu();
                    }}>
                    <Text style={styles.menuItemText}>
                      {allCleared ? t('selection.markUncleared') : t('selection.markCleared')}
                    </Text>
                    <Keycaps keys={['C']} />
                  </Pressable>
                  <View style={styles.menuDivider} />
                  <Pressable
                    style={({ pressed }) => [
                      styles.menuItem,
                      !canMatch && styles.menuItemDisabled,
                      pressed && canMatch && styles.menuItemPressed,
                    ]}
                    disabled={!canMatch}
                    onPress={() => {
                      onMatch();
                      closeMenu();
                    }}>
                    <Text style={styles.menuItemText}>{t('selection.match')}</Text>
                    <Keycaps keys={['M']} />
                  </Pressable>
                  <Pressable
                    style={({ pressed }) => [
                      styles.menuItem,
                      !hasMatched && styles.menuItemDisabled,
                      pressed && hasMatched && styles.menuItemPressed,
                    ]}
                    disabled={!hasMatched}
                    onPress={() => {
                      onUnmatch();
                      closeMenu();
                    }}>
                    <Text style={styles.menuItemText}>{t('selection.unmatch')}</Text>
                    <Keycaps keys={['shift', 'U']} />
                  </Pressable>
                  <Pressable
                    style={({ pressed }) => [styles.menuItem, pressed && styles.menuItemPressed]}
                    onPress={() => {
                      onDuplicate();
                      closeMenu();
                    }}>
                    <Text style={styles.menuItemText}>{t('selection.duplicate')}</Text>
                    <Keycaps keys={['shift', 'D']} />
                  </Pressable>
                  <Pressable
                    style={({ pressed }) => [styles.menuItem, pressed && styles.menuItemPressed]}
                    onPress={() => {
                      onMemo();
                      closeMenu();
                    }}>
                    <Text style={styles.menuItemText}>{t('selection.memo')}</Text>
                  </Pressable>
                  <Pressable
                    style={({ pressed }) => [styles.menuItem, pressed && styles.menuItemPressed]}
                    onPress={() => setMenu('more-move')}>
                    <Text style={styles.menuItemText}>{t('selection.moveToAccount')}</Text>
                    <Ionicons name="chevron-forward" size={14} color={colors.muted} />
                  </Pressable>
                  <View style={styles.menuDivider} />
                  <Pressable
                    style={({ pressed }) => [styles.menuItem, pressed && styles.menuItemPressed]}
                    onPress={() => {
                      onExport();
                      closeMenu();
                    }}>
                    <Text style={styles.menuItemText}>
                      {t('selection.export', { count })}
                    </Text>
                  </Pressable>
                  <View style={styles.menuDivider} />
                  <Pressable
                    style={({ pressed }) => [styles.menuItem, pressed && styles.menuItemPressed]}
                    onPress={() => {
                      onDelete();
                      closeMenu();
                    }}>
                    <Text style={[styles.menuItemText, styles.menuItemDanger]}>{tCommon('delete')}</Text>
                    <Keycaps keys={['delete']} />
                  </Pressable>
                </>
              )}
            </Pressable>
          </Pressable>
        </Modal>
      ) : null}

      <SelectionPill count={t('selection.count', { count })} onClose={onClose} closeLabel={t('selection.clear')}>
        <SelectionPillDivider />
        <View ref={(v) => { payeeRef.current = v; }} collapsable={false}>
          <SelectionPillButton
            icon="person"
            label={t('selection.payee')}
            accessibilityLabel={t('selection.payeeLabel')}
            onPress={() => openMenu('payee', payeeRef.current)}
          />
        </View>
        <View ref={(v) => { catRef.current = v; }} collapsable={false}>
          <SelectionPillButton
            icon="checkbox"
            label={t('selection.categorize')}
            accessibilityLabel={t('selection.categorizeLabel')}
            onPress={() => openMenu('categorize', catRef.current)}
          />
        </View>
        <View ref={(v) => { flagRef.current = v; }} collapsable={false}>
          <SelectionPillButton
            icon="flag"
            label={t('selection.flag')}
            accessibilityLabel={t('selection.flagLabel')}
            onPress={() => openMenu('flag', flagRef.current)}
          />
        </View>
        <SelectionPillDivider />
        <View ref={(v) => { moreRef.current = v; }} collapsable={false}>
          <SelectionPillButton
            icon="ellipsis-horizontal"
            label={t('selection.more')}
            accessibilityLabel={t('menu.moreActions')}
            onPress={() => openMenu('more', moreRef.current)}
          />
        </View>
      </SelectionPill>
    </>
  );
}

/** YNAB-style keycap hint — light chip row, right-aligned inside a menu item. */
function Keycaps({ keys }: { keys: readonly string[] }) {
  return (
    <View style={styles.keycaps}>
      {keys.map((k) => (
        <View key={k} style={styles.keycap}>
          <Text style={styles.keycapText}>{k}</Text>
        </View>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  scrim: { flex: 1 },
  menu: {
    position: 'absolute',
    width: MENU_W,
    maxHeight: MENU_H,
    backgroundColor: colors.card2,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: colors.border2,
    paddingVertical: 6,
    shadowColor: colors.black,
    shadowOpacity: 0.4,
    shadowRadius: 12,
    shadowOffset: { width: 0, height: 6 },
    elevation: 12,
  },
  menuItem: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    minHeight: 30,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  menuItemPressed: { backgroundColor: colors.hover },
  menuItemDisabled: { opacity: 0.4 },
  menuItemDanger: { color: colors.redFg },
  menuItemCreate: { color: colors.indigo2, fontWeight: '600' },
  menuItemText: { color: colors.text, fontSize: 13, flexShrink: 1 },
  search: {
    marginHorizontal: 8,
    marginBottom: 4,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 6,
    borderWidth: 1,
    borderColor: colors.border2,
    backgroundColor: colors.card,
    color: colors.text,
    fontSize: 13,
  },
  menuGroup: {
    color: colors.muted,
    fontSize: 11,
    fontWeight: '700',
    paddingHorizontal: 12,
    paddingTop: 8,
    paddingBottom: 2,
  },
  menuDivider: { height: 1, backgroundColor: colors.border2, marginVertical: 4 },
  menuDot: { width: 12, height: 12, borderRadius: 6 },
  menuEmpty: { color: colors.muted, fontSize: 12, paddingHorizontal: 12, paddingVertical: 8 },
  keycaps: { flexDirection: 'row', gap: 4, marginLeft: 'auto', flexShrink: 0 },
  keycap: {
    backgroundColor: colors.white,
    borderRadius: 4,
    paddingHorizontal: 5,
    paddingVertical: 1,
    minWidth: 16,
    alignItems: 'center',
  },
  keycapText: { color: colors.text, fontSize: 10, fontWeight: '600' },
});
