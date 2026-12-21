/**
 * The one merge dialog: the delete-with-transactions fallback, "Merge into…"
 * and the list's multi-select all open it. The selected payees are listed
 * with a radio to pick the one kept (default: the one with the most
 * transactions), its name is editable, the dialog previews "old → kept", and
 * confirming calls budget_payees_merge_many so the merge can be undone.
 * With one payee selected (the detail flows), a searchable picker adds the
 * payee to merge into it.
 */

import { useState } from 'react';
import { Modal, Pressable, ScrollView, Text, TextInput, View } from 'react-native';

import { Combobox } from '@/ui/combobox';
import { colors } from '@/ui/theme';

import type { PayeeAdminRow } from '@/budget/data/rows';
import { displaySystemName } from '@/domain/systemNames';
import { tCommon } from '@shared/i18n/common';
import { t } from './i18n';
import {
  defaultKeptId,
  mergePreviewRows,
  mergeRequest,
  type MergeRequest,
} from './merge.logic';
import { styles } from './styles';

export function MergeDialog({
  payees,
  candidates,
  error,
  busy,
  onConfirm,
  onCancel,
}: {
  /** The payees taking part: the selection, or the one payee of the detail flows. */
  payees: readonly PayeeAdminRow[];
  /** Other live, non-transfer payees: offered only when one payee came in. */
  candidates: readonly PayeeAdminRow[];
  error: string | null;
  busy: boolean;
  onConfirm: (request: MergeRequest) => void;
  onCancel: () => void;
}) {
  const [group, setGroup] = useState<PayeeAdminRow[]>(() => [...payees]);
  const [keepId, setKeepId] = useState<string | null>(() => defaultKeptId(payees));
  const [name, setName] = useState(() => {
    const id = defaultKeptId(payees);
    return payees.find((p) => p.id === id)?.name ?? '';
  });
  const [query, setQuery] = useState('');

  const kept = group.find((p) => p.id === keepId) ?? null;
  const previewRows = mergePreviewRows(group, keepId, name);
  const request = mergeRequest(group, keepId, name);
  const options = candidates
    .filter((c) => !group.some((p) => p.id === c.id))
    .map((c) => ({ key: c.id, label: displaySystemName(c.name), searchText: c.name }));

  const chooseKeep = (payee: PayeeAdminRow) => {
    setKeepId(payee.id);
    setName(payee.name);
  };

  const pickPayee = (id: string) => {
    const picked = candidates.find((c) => c.id === id);
    if (!picked || group.some((p) => p.id === picked.id)) return;
    const next = [...group, picked];
    const nextKeep = defaultKeptId(next);
    setGroup(next);
    setKeepId(nextKeep);
    setName(next.find((p) => p.id === nextKeep)?.name ?? '');
    setQuery(displaySystemName(picked.name));
  };

  const submit = () => {
    if (request && !busy) onConfirm(request);
  };

  return (
    <Modal visible transparent animationType="fade" onRequestClose={onCancel}>
      <Pressable style={styles.mergeScrim} onPress={onCancel}>
        <Pressable style={styles.mergeCard} onPress={(e) => e.stopPropagation()}>
          <ScrollView
            style={styles.mergeScroll}
            contentContainerStyle={styles.mergeScrollContent}
            keyboardShouldPersistTaps="handled">
            <Text style={styles.mergeTitle}>{t('merge.title')}</Text>

            <Text style={styles.sectionLabel}>{t('merge.keepHint')}</Text>
            {group.map((payee) => {
              const on = payee.id === keepId;
              return (
                <Pressable
                  key={payee.id}
                  onPress={() => chooseKeep(payee)}
                  accessibilityRole="radio"
                  accessibilityState={{ checked: on }}
                  style={styles.mergeRow}>
                  <Text style={[styles.radioDot, on && styles.radioDotOn]}>{on ? '●' : '○'}</Text>
                  <View style={styles.radioText}>
                    <Text style={styles.radioTitle} numberOfLines={2}>
                      {displaySystemName(payee.name)}
                    </Text>
                    <Text style={styles.radioSub}>
                      {t('merge.transactions', { count: payee.transaction_count })}
                    </Text>
                  </View>
                </Pressable>
              );
            })}

            {group.length === 1 ? (
              <>
                <Text style={styles.sectionLabel}>{t('merge.targetLabel')}</Text>
                <Text style={styles.mergeCopy}>{t('merge.pickOther')}</Text>
                <Combobox
                  value={query}
                  onChangeText={setQuery}
                  options={options}
                  onPick={pickPayee}
                  placeholder={t('merge.search')}
                  chevron
                  autoFocus
                  containerStyle={styles.mergeSelect}
                  accessibilityLabel={t('merge.targetLabel')}
                />
              </>
            ) : null}

            <Text style={styles.sectionLabel}>{t('merge.nameLabel')}</Text>
            <View style={styles.nameRow}>
              <TextInput
                value={name}
                onChangeText={setName}
                style={styles.nameInput}
                accessibilityLabel={t('merge.nameLabel')}
                placeholder={kept?.name}
                placeholderTextColor={colors.faint}
              />
            </View>

            {previewRows.length > 0 ? (
              <View style={styles.mergePreview}>
                {previewRows.map((row) => (
                  <Text key={row.id} style={styles.mergeCopy}>
                    {t('merge.preview', { from: row.from, to: row.to })}
                  </Text>
                ))}
              </View>
            ) : null}
            <Text style={[styles.mergeCopy, styles.mergeNote]}>{t('merge.note')}</Text>

            {error ? (
              <Text style={styles.error} accessibilityRole="alert">
                {error}
              </Text>
            ) : null}
          </ScrollView>

          <View style={styles.mergeActions}>
            <Pressable onPress={onCancel} accessibilityRole="button">
              <Text style={styles.linkText}>{tCommon('cancel')}</Text>
            </Pressable>
            <Pressable
              onPress={submit}
              disabled={!request || busy}
              accessibilityRole="button"
              accessibilityState={{ disabled: !request || busy }}
              style={[styles.mergeBtn, (!request || busy) && styles.mergeBtnOff]}>
              <Text style={styles.mergeBtnText}>{t('merge.confirm')}</Text>
            </Pressable>
          </View>
        </Pressable>
      </Pressable>
    </Modal>
  );
}
