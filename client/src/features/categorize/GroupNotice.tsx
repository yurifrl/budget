import type { ReactNode } from 'react';
import { ActivityIndicator, Text, View } from 'react-native';
import { Action, Glyph, r } from '@/ui/ReviewControls';
import { colors } from '@/ui/theme';
import { t } from './i18n';

export function GroupNotice({
  text,
  busy,
  failed,
  dismiss,
  retry,
  children,
}: {
  text: string;
  busy: boolean;
  failed?: boolean;
  dismiss?: () => void;
  retry?: () => void;
  children?: ReactNode;
}) {
  if (!text) return null;
  const color = failed ? colors.yellow : colors.violetLight;
  return (
    <View
      style={[
        r.inline,
        r.field,
        { backgroundColor: colors.review, borderColor: failed ? colors.yellow : colors.violetLine },
      ]}
    >
      {busy && !failed ? (
        <ActivityIndicator color={color} size="small" />
      ) : (
        <Glyph name={failed ? 'alert-circle-outline' : 'information-outline'} color={color} />
      )}
      <Text accessibilityLiveRegion="polite" style={[r.flex, r.bold, { lineHeight: 19 }]}>
        {text}
      </Text>
      {children}
      {retry && <Action small icon="refresh" label={t('transferPayee.retry')} onPress={retry} />}
      {!busy && !retry && dismiss && <Action small iconOnly icon="close" label={t('jev.dismiss')} onPress={dismiss} />}
    </View>
  );
}
