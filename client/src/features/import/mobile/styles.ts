/** Styles shared by the phone import page's cards. */

import { StyleSheet } from 'react-native';

import { colors, radius } from '@/ui/theme';

export const styles = StyleSheet.create({
  card: { backgroundColor: colors.card, borderWidth: 1, borderColor: colors.border, borderRadius: radius.r },
  sectionTitle: { color: colors.muted, fontSize: 13, fontWeight: '700' },
  sectionHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12, minHeight: 32 },
  link: { color: colors.indigo3, fontSize: 14, fontWeight: '600' },
  /** A control waiting for an import in flight. */
  locked: { opacity: 0.5 },
  title: { color: colors.text, fontSize: 16, fontWeight: '600' },
  sub: { color: colors.muted, fontSize: 13 },
  inflow: { color: colors.greenPillFg },
  outflow: { color: colors.redFg },
  amount: { fontSize: 15, fontWeight: '700', fontVariant: ['tabular-nums'] },
  notice: { borderRadius: radius.card10, backgroundColor: colors.redPillBg, padding: 12, gap: 4 },
  noticeText: { color: colors.redFg, fontSize: 14, lineHeight: 19 },
  warn: { borderRadius: radius.card10, backgroundColor: colors.yellowPillBg, padding: 12, gap: 4 },
  warnText: { color: colors.yellowPillFg, fontSize: 13, lineHeight: 18 },
});
