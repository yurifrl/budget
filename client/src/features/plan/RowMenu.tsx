import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Pressable, Text, TextInput, type TextInputInstance, View } from 'react-native';

import { personLabel, sharedLabel, type Person } from '@/domain/people';
import { PersonFace } from '@/ui/PersonFace';
import { tCommon } from '@shared/i18n/common';
import { displaySystemName } from '@/domain/systemNames';
import { useClampedMenuTop } from './BundleMenus';
import { t } from './i18n';
import { styles } from './styles';

/**
 * Absolutely-positioned context menu for a grid row (YNAB parity, syscd-app-42c):
 * desktop gets the two-stage popover — item list, then an inline rename form
 * (name input + Hide / Delete / Cancel / OK). `batch` marks a multi-row
 * selection: Hide/Delete act on the whole selection, rename is disabled.
 */
export function RowMenu({
  menu,
  name,
  desktop,
  batch,
  initialRename = false,
  bundleItems = null,
  people,
  /** The menu belongs to the Archived page: its item puts the category back. */
  archived = false,
  currentOwnerId,
  onAssign,
  accounts,
  currentAccountId,
  inheritAccountName = null,
  onAssignAccount,
  onClose,
  onRename,
  onArchive,
  onDelete,
  onCommitRename,
}: {
  menu: { id: string; kind: 'category' | 'group'; x: number; y: number };
  name: string;
  desktop: boolean;
  batch: boolean;
  /** xvu: right-click opens the popover straight into the rename form. */
  initialRename?: boolean;
  /** Bundle entries (Add to bundle ▸ / New bundle… / Remove from bundle) for category menus. */
  bundleItems?: ReactNode;
  /** The menu belongs to the Archived page: its item puts the category back. */
  archived?: boolean;
  /** Budget members; the "Assign to" list shows when there is at least one person (the viewer counts). */
  people: readonly Person[];
  /** The category's current owner (undefined for a group, null = Shared). */
  currentOwnerId?: string | null;
  onAssign: (userId: string | null) => void;
  /** Open on-budget accounts the row can be filed under; no list = no account section. */
  accounts: readonly { id: string; name: string }[];
  /** The row's own label (undefined for a group, null = none). */
  currentAccountId?: string | null;
  /** A category whose group carries a label: what clearing the own label falls back to. */
  inheritAccountName?: string | null;
  onAssignAccount: (accountId: string | null) => void;
  onClose: () => void;
  onRename: (() => void) | null;
  onArchive: (() => void) | null;
  /** Null when the row cannot be deleted (a card's payment category): the item is not offered. */
  onDelete: (() => void) | null;
  onCommitRename?: (name: string) => void;
}) {
  const [renaming, setRenaming] = useState(initialRename);
  const pos = useClampedMenuTop(menu.y);
  const [draft, setDraft] = useState(name);
  const renameRef = useRef<TextInputInstance>(null);

  // Escape (and Enter-to-commit) close the menu — web only, capture so the
  // grid's own shortcuts don't eat it first.
  useEffect(() => {
    if (process.env.EXPO_OS !== 'web') return undefined;
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [onClose]);

  useEffect(() => {
    if (desktop && renaming) {
      const timer = window.setTimeout(() => renameRef.current?.focus(), 0);
      return () => window.clearTimeout(timer);
    }
    return undefined;
  }, [desktop, renaming]);

  const startRename = () => {
    if (desktop && !batch) setRenaming(true);
    else onRename?.();
  };

  const commitRename = () => {
    const next = draft.trim();
    if (next && onCommitRename) {
      onCommitRename(next);
      onClose();
    } else if (!next) {
      setRenaming(false);
    }
  };

  const isGroup = menu.kind === 'group';
  const assignBlock =
    people.length > 0 ? (
        <View accessibilityRole="menu" accessibilityLabel={t('menu.assignLabel')}>
          <Text style={styles.menuSubhead}>{isGroup ? t('menu.assignGroupHeading') : t('menu.assignHeading')}</Text>
          {[null, ...people].map((p) => {
            const label = p ? personLabel(p) : sharedLabel();
            const on = currentOwnerId !== undefined && (p?.user_id ?? null) === currentOwnerId;
            return (
              <Pressable
                key={p?.user_id ?? 'shared'}
                style={[styles.menuItem, styles.menuRow]}
                accessibilityRole="menuitem"
                accessibilityLabel={t('menu.assignPersonLabel', { name: label })}
                onPress={() => onAssign(p?.user_id ?? null)}>
                <PersonFace person={p} size={18} />
                <Text style={[styles.menuItemText, { flex: 1 }]} numberOfLines={1}>
                  {label}
                </Text>
                {on ? <Text style={styles.menuOk}>✓</Text> : null}
              </Pressable>
            );
          })}
        </View>
    ) : null;

  /** The account section (label by account): the row's own label, else its group's. */
  const accountBlock =
    accounts.length > 0 ? (
      <View accessibilityRole="menu" accessibilityLabel={t('menu.accountLabel')}>
        <Text style={styles.menuSubhead}>{isGroup ? t('menu.accountGroupHeading') : t('menu.accountHeading')}</Text>
        {[null, ...accounts].map((a) => {
          const label = a ? a.name : inheritAccountName ? t('menu.accountInherit', { name: inheritAccountName }) : t('menu.accountNone');
          const on = currentAccountId !== undefined && (a?.id ?? null) === currentAccountId;
          return (
            <Pressable
              key={a?.id ?? 'none'}
              style={[styles.menuItem, styles.menuRow]}
              accessibilityRole="menuitem"
              accessibilityLabel={t('menu.accountItemLabel', { name: label })}
              onPress={() => onAssignAccount(a?.id ?? null)}>
              <Text style={[styles.menuItemText, { flex: 1 }]} numberOfLines={1}>
                {label}
              </Text>
              {on ? <Text style={styles.menuOk}>✓</Text> : null}
            </Pressable>
          );
        })}
      </View>
    ) : null;
  return (
    <Pressable style={styles.menuBackdrop} onPress={onClose}>
      {/* Swallow clicks so item presses don't bubble to the backdrop and close. */}
      <Pressable
        onPress={(e) => e.stopPropagation()}
        onLayout={pos.onLayout}
        style={[styles.rowMenuCard, { left: Math.max(12, menu.x - 190), top: pos.top }]}>
        {renaming ? (
          <View style={styles.renameField}>
            <TextInput
              ref={renameRef}
              value={draft}
              onChangeText={setDraft}
              onSubmitEditing={commitRename}
              onEndEditing={commitRename}
              style={styles.menuRenameInput}
              accessibilityLabel={t('row.renameLabel')}
            />
            <View style={styles.renameRow}>
              {isGroup ? null : (
                <Pressable style={styles.menuItem} onPress={onArchive ?? undefined} disabled={!onArchive}>
                  <Text style={styles.menuItemText}>{t(archived ? 'menu.unarchive' : 'menu.archive')}</Text>
                </Pressable>
              )}
              {onDelete ? (
                <Pressable style={styles.menuItem} onPress={onDelete}>
                  <Text style={styles.menuItemTextDanger}>{tCommon('delete')}</Text>
                </Pressable>
              ) : null}
              <Pressable style={styles.menuItem} onPress={() => setRenaming(false)}>
                <Text style={styles.menuItemText}>{tCommon('cancel')}</Text>
              </Pressable>
              <Pressable style={styles.menuItem} onPress={commitRename}>
                <Text style={styles.menuOk}>{tCommon('ok')}</Text>
              </Pressable>
            </View>
            {bundleItems}
            {assignBlock}
            {accountBlock}
          </View>
        ) : (
          <View>
            <Text style={styles.menuRowName}>{displaySystemName(name)}</Text>
            <Pressable style={styles.menuItem} onPress={onRename && !batch ? startRename : undefined} disabled={!onRename || batch}>
              <Text style={[styles.menuItemText, (!onRename || batch) && styles.viewsBtnDisabled]}>
                {t('menu.rename')}
              </Text>
            </Pressable>
            {onArchive ? (
              <Pressable style={styles.menuItem} onPress={onArchive}>
                <Text style={styles.menuItemText}>{t(archived ? 'menu.unarchive' : 'menu.archive')}</Text>
              </Pressable>
            ) : null}
            {bundleItems}
            {assignBlock}
            {accountBlock}
            {onDelete ? (
              <Pressable style={styles.menuItem} onPress={onDelete}>
                <Text style={styles.menuItemTextDanger}>{tCommon('delete')}</Text>
              </Pressable>
            ) : null}
          </View>
        )}
      </Pressable>
    </Pressable>
  );
}
