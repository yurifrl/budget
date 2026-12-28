/**
 * The row editor on the phone: a bottom sheet with the payee, date, memo and
 * amount of one parsed transaction. Fields are local until Save, so closing
 * the sheet with the keyboard open never half-applies an edit.
 */

import { Ionicons } from '@expo/vector-icons';
import { useState } from 'react';
import { KeyboardAvoidingView, Modal, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View, type TextInputProps } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { tCommon } from '@shared/i18n/common';

import { displaySystemName } from '@/domain/systemNames';
import { useMoneyFormat } from '@/ui/moneyFormat';
import { colors, radius } from '@/ui/theme';
import { t } from '../i18n';
import type { DraftImportRow } from '../parsers';
import { rowEdit, rowEditPatch, type RowEdit } from './mobileImport.logic';
import { PayeeSearch } from './PayeeSearch';
import { styles as shared } from './styles';

export function EditRowSheet({
  row,
  payees,
  onSave,
  onClose,
}: {
  row: DraftImportRow;
  payees: { key: string; label: string }[];
  onSave: (patch: Partial<DraftImportRow>) => void;
  onClose: () => void;
}) {
  const format = useMoneyFormat();
  const insets = useSafeAreaInsets();
  const [edit, setEdit] = useState<RowEdit>(() => rowEdit(row, format));
  const [error, setError] = useState<'date' | 'amount' | null>(null);
  const [choosingPayee, setChoosingPayee] = useState(false);
  const change = (patch: Partial<RowEdit>) => {
    setEdit((prev) => ({ ...prev, ...patch }));
    setError(null);
  };
  const save = () => {
    const result = rowEditPatch(row, edit, format);
    if ('error' in result) {
      setError(result.error);
      return;
    }
    onSave(result.patch);
    onClose();
  };
  const boundName = edit.payeeId ? payees.find((p) => p.key === edit.payeeId)?.label : undefined;

  return (
    <Modal visible transparent animationType="slide" onRequestClose={choosingPayee ? () => setChoosingPayee(false) : onClose}>
      <KeyboardAvoidingView style={styles.frame} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
        <Pressable style={StyleSheet.absoluteFill} onPress={onClose} accessibilityLabel={tCommon('close')} />
        <View style={[styles.sheet, { paddingBottom: Math.max(16, insets.bottom), marginTop: insets.top + 24 }]}>
          <View style={styles.head}>
            <Pressable onPress={choosingPayee ? () => setChoosingPayee(false) : onClose} accessibilityRole="button" hitSlop={12} style={styles.side}>
              <Text style={styles.cancel}>{choosingPayee ? tCommon('back') : tCommon('cancel')}</Text>
            </Pressable>
            <Text style={shared.title} accessibilityRole="header">
              {choosingPayee ? t('edit.payee') : t('edit.title')}
            </Text>
            {choosingPayee ? (
              <View style={styles.side} />
            ) : (
              <Pressable onPress={save} accessibilityRole="button" hitSlop={12} style={[styles.side, styles.sideEnd]}>
                <Text style={shared.link}>{tCommon('save')}</Text>
              </Pressable>
            )}
          </View>
          {choosingPayee ? (
            <PayeeSearch
              original={row.originalPayee}
              payees={payees}
              onPick={(pick) => {
                change(pick);
                setChoosingPayee(false);
              }}
            />
          ) : (
            <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.form}>
              <View style={styles.field}>
                <Text style={shared.sectionTitle}>{t('edit.payee')}</Text>
                <Pressable onPress={() => setChoosingPayee(true)} accessibilityRole="button" style={[styles.input, styles.payee]}>
                  <Text style={styles.inputText} numberOfLines={1}>
                    {displaySystemName(boundName ?? edit.payee) || t('row.noPayee')}
                  </Text>
                  <Ionicons name="chevron-forward" size={16} color={colors.muted} />
                </Pressable>
                {boundName && boundName !== row.originalPayee ? (
                  <Text style={shared.sub}>{t('row.original', { text: row.originalPayee })}</Text>
                ) : null}
              </View>
              <View style={styles.field}>
                <Text style={shared.sectionTitle}>{t('edit.amount')}</Text>
                <View style={styles.amountRow}>
                  <Direction label={t('mapping.roleOutflow')} on={edit.isOutflow} onPress={() => change({ isOutflow: true })} />
                  <Direction label={t('mapping.roleInflow')} on={!edit.isOutflow} onPress={() => change({ isOutflow: false })} />
                  <Field
                    value={edit.amount}
                    onChangeText={(amount) => change({ amount })}
                    editable={!format.masked}
                    keyboardType="decimal-pad"
                    selectTextOnFocus
                    accessibilityLabel={t('edit.amount')}
                    style={[styles.amount, edit.isOutflow ? shared.outflow : shared.inflow]}
                  />
                </View>
                {error === 'amount' ? <Text style={styles.error}>{t('edit.badAmount')}</Text> : null}
              </View>
              <View style={styles.field}>
                <Text style={shared.sectionTitle}>{t('mapping.roleDate')}</Text>
                <Field
                  value={edit.date}
                  onChangeText={(date) => change({ date })}
                  keyboardType="numbers-and-punctuation"
                  accessibilityLabel={t('cell.dateA11y')}
                />
                {error === 'date' ? <Text style={styles.error}>{t('edit.badDate')}</Text> : null}
              </View>
              <View style={styles.field}>
                <Text style={shared.sectionTitle}>{t('mapping.roleMemo')}</Text>
                <Field value={edit.memo} onChangeText={(memo) => change({ memo })} accessibilityLabel={t('cell.memoA11y')} />
              </View>
            </ScrollView>
          )}
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

function Field({ style, ...props }: TextInputProps) {
  return <TextInput placeholderTextColor={colors.faint} {...props} style={[styles.input, styles.inputText, style]} />;
}

function Direction({ label, on, onPress }: { label: string; on: boolean; onPress: () => void }) {
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="radio"
      aria-checked={on}
      style={[styles.direction, on && styles.directionOn]}>
      <Text style={[styles.directionText, on && { color: colors.text }]}>{label}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  frame: { flex: 1, justifyContent: 'flex-end', alignItems: 'center', backgroundColor: 'rgba(0,0,0,.55)' },
  sheet: {
    width: '100%',
    maxWidth: 640,
    flexShrink: 1,
    backgroundColor: colors.bg2,
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    borderWidth: 1,
    borderBottomWidth: 0,
    borderColor: colors.border,
  },
  head: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 18, paddingVertical: 16 },
  side: { minWidth: 72 },
  sideEnd: { alignItems: 'flex-end' },
  cancel: { color: colors.muted, fontSize: 14, fontWeight: '600' },
  form: { paddingHorizontal: 18, paddingBottom: 12, gap: 18 },
  field: { gap: 7 },
  input: {
    minHeight: 48,
    borderRadius: radius.card10,
    borderWidth: 1,
    borderColor: colors.border2,
    backgroundColor: colors.card2,
    paddingHorizontal: 14,
  },
  // 16px: iOS Safari zooms the page into a smaller focused field.
  inputText: { color: colors.text, fontSize: 16 },
  payee: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 10 },
  amountRow: { flexDirection: 'row', gap: 8 },
  amount: { flex: 1, minWidth: 0, textAlign: 'right', fontWeight: '700', fontVariant: ['tabular-nums'] },
  direction: {
    minHeight: 48,
    justifyContent: 'center',
    paddingHorizontal: 13,
    borderRadius: radius.card10,
    borderWidth: 1,
    borderColor: colors.border,
  },
  directionOn: { backgroundColor: colors.hover, borderColor: colors.indigo2 },
  directionText: { color: colors.muted, fontSize: 14, fontWeight: '600' },
  error: { color: colors.redFg, fontSize: 13 },
});
