import type { ReactNode } from 'react';
import { ActivityIndicator, Pressable, Text, TextInput, View, type KeyboardTypeOptions } from 'react-native';

import { Combobox } from '@/ui/combobox';
import { colors } from '@/ui/theme';
import type { IdentityField } from '@shared/domain/account-identity';
import { MAX_HOLDER_NAME } from '@shared/domain/bank-identity';
import { tCommon } from '@shared/i18n/common';
import { t } from './i18n';
import { bankAction, bankLabel, bankOptions, savedText, sourceNote } from './identity.logic';
import { styles } from './styles';
import type { IdentityEditState } from './useIdentityEdit';

/**
 * BANK DETAILS body: whose account it is and at which bank. The bank fills it
 * for a connected account and the person may correct it; any other account is
 * typed by hand.
 */
export function IdentitySection({
  state,
  editable,
  linked,
}: {
  state: IdentityEditState;
  editable: boolean;
  /** The account has a bank connection, so a sync can fill it. */
  linked: boolean;
}) {
  const { identity, form, drafts, focused, setDraft, focus } = state;
  if (state.loadFailed) {
    return (
      <View style={styles.identityFailed}>
        <Text style={styles.error}>{t('identity.loadFailed')}</Text>
        <Pressable style={[styles.connBtn, styles.identityRetry]} accessibilityRole="button" onPress={state.retry}>
          <Text style={styles.ghostText}>{tCommon('retry')}</Text>
        </Pressable>
      </View>
    );
  }
  if (!identity || !form) return <ActivityIndicator size="small" color={colors.indigo2} />;

  const textOf = (field: IdentityField): string => {
    const draft = drafts[field];
    return draft === undefined ? savedText(field, identity) : (draft ?? '');
  };

  /** Label, input and the line below it: the error, else where the value came from. */
  const row = (field: IdentityField, label: string, input: ReactNode) => {
    const error = focused === field ? undefined : form.errors[field];
    const note = error ?? sourceNote(field, identity, drafts[field], linked);
    const action = editable ? bankAction(field, identity, drafts[field], linked) : null;
    return (
      <View style={[styles.identityField, field === 'bank' ? styles.identityBank : null]}>
        <Text style={styles.label}>{label}</Text>
        {input}
        {note || action ? (
          <View style={styles.identityNoteRow}>
            {note ? <Text style={[styles.identityNote, error ? styles.identityError : null]}>{note}</Text> : null}
            {action ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t('identity.useBankFor', { field: label })}
                hitSlop={8}
                onPress={() => state.useBankValue(field, action)}>
                <Text style={styles.identityAction}>{t('identity.useBank')}</Text>
              </Pressable>
            ) : null}
          </View>
        ) : null}
      </View>
    );
  };

  const field = (name: IdentityField, label: string, placeholder: string, keyboardType?: KeyboardTypeOptions) =>
    row(
      name,
      label,
      <TextInput
        style={[styles.input, styles.identityInput, focused !== name && form.errors[name] ? styles.identityInputError : null]}
        value={textOf(name)}
        onChangeText={(text) => setDraft(name, text)}
        onFocus={() => focus(name)}
        onBlur={() => focus(null)}
        placeholder={placeholder}
        placeholderTextColor={colors.faint}
        editable={editable}
        maxLength={name === 'holderName' ? MAX_HOLDER_NAME : undefined}
        autoCorrect={false}
        keyboardType={keyboardType}
        accessibilityLabel={label}
      />,
    );

  return (
    <View>
      <Text style={[styles.hint, styles.identityHint]}>{t('identity.hint')}</Text>
      {field('holderName', t('identity.holderName'), t('identity.holderNamePlaceholder'))}
      {field('document', t('identity.document'), '000.000.000-00', 'numbers-and-punctuation')}
      {row(
        'bank',
        t('identity.bank'),
        editable ? (
          <Combobox
            value={textOf('bank')}
            onChangeText={(text) => {
              focus('bank');
              setDraft('bank', text);
            }}
            options={bankOptions(textOf('bank'))}
            onPick={(code) => {
              setDraft('bank', bankLabel(code));
              focus(null);
            }}
            placeholder={t('identity.bankPlaceholder')}
            accessibilityLabel={t('identity.bank')}
            dropUp
            style={[styles.input, styles.identityInput, focused !== 'bank' && form.errors.bank ? styles.identityInputError : null]}
          />
        ) : (
          <TextInput style={[styles.input, styles.identityInput]} value={textOf('bank')} editable={false} accessibilityLabel={t('identity.bank')} />
        ),
      )}
      <View style={styles.identityPair}>
        <View style={styles.identityBranch}>{field('branch', t('identity.branch'), '0001', 'numbers-and-punctuation')}</View>
        <View style={styles.identityNumber}>{field('accountNumber', t('identity.accountNumber'), '12345-6', 'numbers-and-punctuation')}</View>
      </View>
    </View>
  );
}
