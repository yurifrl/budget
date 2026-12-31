/** The file step on the phone: the big "Choose file" card, then the loaded file's summary. */

import { Ionicons } from '@expo/vector-icons';
import { ActivityIndicator, Platform, Pressable, StyleSheet, Text, View } from 'react-native';

import { useMoneyFormat } from '@/ui/moneyFormat';
import { colors, radius } from '@/ui/theme';
import { formatLabel, type FileSummary } from '../flow/fileSummary.logic';
import { t } from '../i18n';
import { styles as shared } from './styles';

export function ChooseFileCard({ onPress, incomingName }: { onPress: () => void; incomingName: string | null }) {
  if (incomingName) {
    return (
      <View style={[styles.drop, styles.dropBusy]}>
        <ActivityIndicator color={colors.indigo3} />
        <Text style={shared.sub} numberOfLines={2}>
          {t('file.opening', { name: incomingName })}
        </Text>
      </View>
    );
  }
  return (
    <View style={{ gap: 14 }}>
      <Pressable
        onPress={onPress}
        accessibilityRole="button"
        accessibilityLabel={t('file.chooseTitle')}
        style={({ pressed }) => [styles.drop, pressed && { backgroundColor: colors.hover }]}>
        <View style={styles.dropIcon}>
          <Ionicons name="document-text-outline" size={30} color={colors.indigo3} />
        </View>
        <Text style={styles.dropTitle}>{t('file.chooseTitle')}</Text>
        <Text style={[shared.sub, styles.center]}>{t('file.formats')}</Text>
      </Pressable>
      {Platform.OS === 'ios' ? (
        <View style={styles.tip}>
          <Ionicons name="share-outline" size={20} color={colors.muted} />
          <Text style={[shared.sub, { flex: 1, lineHeight: 18 }]}>{t('file.shareTip')}</Text>
        </View>
      ) : null}
    </View>
  );
}

export function FileCard({
  name,
  summary,
  selection,
  locked,
  onReplace,
}: {
  name: string;
  /** Null while the columns are still being mapped. */
  summary: FileSummary | null;
  selection?: Pick<FileSummary, 'inflowCents' | 'outflowCents'>;
  locked: boolean;
  onReplace: () => void;
}) {
  const { formatDate, formatMoney } = useMoneyFormat();
  return (
    <View style={[shared.card, styles.file]}>
      <View style={styles.fileHead}>
        <View style={styles.fileIcon}>
          <Ionicons name="document-text" size={20} color={colors.indigo3} />
        </View>
        <View style={{ flex: 1, gap: 2 }}>
          <Text style={shared.title} numberOfLines={1} ellipsizeMode="middle">
            {name}
          </Text>
          <Text style={shared.sub}>{summary ? formatLabel(summary.format) : t('file.unknownFormat')}</Text>
        </View>
        <Pressable onPress={onReplace} disabled={locked} accessibilityRole="button" hitSlop={12} style={locked && shared.locked}>
          <Text style={shared.link}>{t('file.replace')}</Text>
        </Pressable>
      </View>
      {summary ? (
        <>
          <Text style={styles.range}>
            {t('file.range', { count: summary.count, from: formatDate(summary.from), to: formatDate(summary.to) })}
          </Text>
          <View style={styles.totals}>
            <Total label={selection ? t('file.selectedIn') : t('file.totalIn')} value={formatMoney((selection ?? summary).inflowCents)} tone={shared.inflow} />
            <View style={styles.rule} />
            <Total label={selection ? t('file.selectedOut') : t('file.totalOut')} value={formatMoney((selection ?? summary).outflowCents)} tone={shared.outflow} />
          </View>
        </>
      ) : null}
    </View>
  );
}

function Total({ label, value, tone }: { label: string; value: string; tone: { color: string } }) {
  return (
    <View style={{ flex: 1, gap: 2 }}>
      <Text style={shared.sub}>{label}</Text>
      <Text style={[styles.totalValue, tone]} numberOfLines={1} adjustsFontSizeToFit>
        {value}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  drop: {
    alignItems: 'center',
    gap: 10,
    paddingVertical: 44,
    paddingHorizontal: 24,
    borderRadius: radius.r,
    borderWidth: 1.5,
    borderStyle: 'dashed',
    borderColor: colors.reviewLine,
    backgroundColor: colors.card,
  },
  dropBusy: { borderStyle: 'solid', borderColor: colors.border },
  dropIcon: {
    width: 64,
    height: 64,
    borderRadius: 32,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.indigoSoft,
    marginBottom: 4,
  },
  dropTitle: { color: colors.text, fontSize: 19, fontWeight: '700' },
  center: { textAlign: 'center', lineHeight: 19 },
  tip: { flexDirection: 'row', gap: 12, alignItems: 'center', paddingHorizontal: 6 },
  file: { padding: 14, gap: 12 },
  fileHead: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  fileIcon: {
    width: 38,
    height: 38,
    borderRadius: radius.card10,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.indigoSoft,
  },
  range: { color: colors.text, fontSize: 14 },
  totals: { flexDirection: 'row', gap: 14, borderTopWidth: 1, borderTopColor: colors.border, paddingTop: 12 },
  rule: { width: 1, backgroundColor: colors.border },
  totalValue: { fontSize: 17, fontWeight: '700', fontVariant: ['tabular-nums'] },
});
