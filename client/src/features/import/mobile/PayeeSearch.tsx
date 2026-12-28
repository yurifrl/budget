/** Choosing a row's payee on the phone: a budget payee, the statement's own text, or a name typed here. */

import { useState } from 'react';
import { FlatList, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';

import { displaySystemName, matchesSystemName } from '@/domain/systemNames';
import { colors, radius } from '@/ui/theme';
import { t } from '../i18n';
import { styles as shared } from './styles';

export function PayeeSearch({
  original,
  payees,
  onPick,
}: {
  /** The statement's text at parse time. */
  original: string;
  payees: { key: string; label: string }[];
  /** `payee` is set only for free text; a budget payee keeps the row's own. */
  onPick: (pick: { payeeId: string | null; payee?: string }) => void;
}) {
  const [text, setText] = useState('');
  const typed = text.trim();
  const query = typed.toLowerCase();
  const shown = query ? payees.filter((p) => matchesSystemName(p.label, query)) : payees;
  const isNew = typed !== '' && !payees.some((p) => p.label.toLowerCase() === query);
  return (
    <FlatList
      data={shown}
      keyExtractor={(p) => p.key}
      keyboardShouldPersistTaps="handled"
      style={styles.list}
      ListHeaderComponent={
        <View style={{ gap: 4 }}>
          <TextInput
            value={text}
            onChangeText={setText}
            autoFocus
            autoCorrect={false}
            placeholder={t('payee.search')}
            placeholderTextColor={colors.muted}
            accessibilityLabel={t('payee.search')}
            style={styles.search}
          />
          {isNew ? <Choice label={t('payee.useTyped', { name: typed })} accent onPress={() => onPick({ payeeId: null, payee: typed })} /> : null}
          {original && !query ? (
            <Choice label={t('payee.useOriginal', { text: original })} accent onPress={() => onPick({ payeeId: null, payee: original })} />
          ) : null}
        </View>
      }
      renderItem={({ item }) => <Choice label={displaySystemName(item.label)} onPress={() => onPick({ payeeId: item.key })} />}
    />
  );
}

function Choice({ label, accent = false, onPress }: { label: string; accent?: boolean; onPress: () => void }) {
  return (
    <Pressable onPress={onPress} accessibilityRole="button" style={({ pressed }) => [styles.row, pressed && { backgroundColor: colors.hover }]}>
      <Text style={accent ? shared.link : styles.name} numberOfLines={2}>
        {label}
      </Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  list: { height: 440, flexGrow: 0, flexShrink: 1, paddingHorizontal: 18 },
  search: {
    minHeight: 48,
    borderRadius: radius.card10,
    borderWidth: 1,
    borderColor: colors.border2,
    backgroundColor: colors.card2,
    color: colors.text,
    fontSize: 16,
    paddingHorizontal: 14,
  },
  row: { minHeight: 48, justifyContent: 'center', paddingHorizontal: 4, borderBottomWidth: 1, borderBottomColor: colors.border },
  name: { color: colors.text, fontSize: 16 },
});
