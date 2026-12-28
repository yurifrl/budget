/** After an import on the phone: what went in, what was already there, and where to go next. */

import { Ionicons } from '@expo/vector-icons';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { tCommon } from '@shared/i18n/common';

import { colors } from '@/ui/theme';
import type { ImportOutcome } from '../flow/importFlow.logic';
import { t } from '../i18n';
import { BottomBar } from './BottomBar';
import { styles as shared } from './styles';

export function ImportDone({
  outcome,
  accountName,
  rulesSaved,
  rulesError,
  topPad,
  onDone,
  onAnother,
}: {
  outcome: ImportOutcome;
  accountName: string;
  rulesSaved: number;
  rulesError: string | null;
  topPad: number;
  onDone: () => void;
  onAnother: () => void;
}) {
  const nothingNew = outcome.imported === 0;
  return (
    <View style={styles.screen}>
      <View style={[styles.body, { paddingTop: topPad }]}>
        <View style={[styles.badge, nothingNew && styles.badgeQuiet]}>
          <Ionicons name={nothingNew ? 'copy-outline' : 'checkmark'} size={44} color={nothingNew ? colors.muted : colors.greenPillFg} />
        </View>
        <Text style={styles.title} accessibilityRole="header">
          {nothingNew ? t('done.nothingNew') : t('review.imported', { count: outcome.imported })}
        </Text>
        <Text style={styles.line}>{t('done.into', { account: accountName })}</Text>
        {outcome.duplicates > 0 ? <Text style={styles.line}>{t('done.duplicates', { count: outcome.duplicates })}</Text> : null}
        {rulesSaved > 0 && !rulesError ? <Text style={styles.line}>{t('done.rules', { count: rulesSaved })}</Text> : null}
        {rulesError ? (
          <View style={shared.notice}>
            <Text style={shared.noticeText}>{rulesError}</Text>
          </View>
        ) : null}
        <Pressable onPress={onAnother} accessibilityRole="button" hitSlop={10} style={{ marginTop: 14 }}>
          <Text style={shared.link}>{t('review.importAnother')}</Text>
        </Pressable>
      </View>
      <BottomBar label={tCommon('done')} note={null} onPress={onDone} />
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  body: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 8, paddingHorizontal: 28 },
  badge: {
    width: 92,
    height: 92,
    borderRadius: 46,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.greenPillBg,
    marginBottom: 12,
  },
  badgeQuiet: { backgroundColor: colors.grayPillBg },
  title: { color: colors.text, fontSize: 22, fontWeight: '700', textAlign: 'center' },
  line: { color: colors.muted, fontSize: 15, textAlign: 'center', lineHeight: 21 },
});
