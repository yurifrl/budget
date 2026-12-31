import Icon from '@expo/vector-icons/MaterialCommunityIcons';
import { useState, type ComponentProps, type ReactNode } from 'react';
import {
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  KeyboardAvoidingView,
  Platform,
  useWindowDimensions,
} from 'react-native';
import { colors as c } from './theme';

type SymbolName = ComponentProps<typeof Icon>['name'];
export function Glyph({ name, color = c.text, size = 19 }: { name: SymbolName; color?: string; size?: number }) {
  return <Icon name={name} size={size} color={color} accessible={false} />;
}
export function Merchant({ name, size = 25 }: { name: string; size?: number }) {
  const icon: SymbolName = /uber|99 taxi|lyft|transport/i.test(name)
    ? 'car-outline'
    : /amazon|mercado livre/i.test(name)
      ? 'package-variant-closed'
      : /netflix|stream/i.test(name)
        ? 'television-play'
        : /eats|food|restaur|café|cafe|padaria/i.test(name)
          ? 'food-outline'
          : /mercado|market|loja/i.test(name)
            ? 'cart-outline'
            : /sal[aá]rio|salary/i.test(name)
              ? 'briefcase-outline'
              : /pix|transfer/i.test(name)
                ? 'swap-horizontal'
                : /bank|ita[uú]|banco/i.test(name)
                  ? 'bank-outline'
                  : 'storefront-outline';
  return <Glyph name={icon} size={size} />;
}
export function BankMark({ name }: { name: string }) {
  const itau = /ita[uú]/i.test(name),
    nu = /nubank/i.test(name);
  return (
    <View style={[r.bank, { backgroundColor: itau ? '#1745af' : nu ? '#8022ca' : c.card2 }]}>
      {itau || nu ? (
        <Text style={{ fontSize: itau ? 10 : 14, color: itau ? '#ffd74a' : c.white, fontWeight: '900' }}>
          {itau ? name.match(/ita[uú]/i)?.[0] : 'nu'}
        </Text>
      ) : (
        <Glyph name="bank-outline" size={16} />
      )}
    </View>
  );
}
/** How many things wait behind a button or tab; nothing while there are none or it is not known yet. */
function CountBadge({ count, on }: { count?: number; on?: boolean }) {
  if (!count) return null;
  return (
    <View style={[r.count, on && r.countOn]}>
      <Text style={[r.countText, on && { color: c.white }]}>{count}</Text>
    </View>
  );
}
const withCount = (label: string, count?: number) => (count ? `${label} (${count})` : label);
export function Action({
  label,
  count,
  icon,
  onPress,
  active,
  accent,
  disabled,
  small,
  iconOnly,
  fill,
}: {
  label: string;
  /** What waits behind the button (`CountBadge`). */
  count?: number;
  icon?: SymbolName;
  onPress: () => void;
  active?: boolean;
  accent?: boolean;
  disabled?: boolean;
  small?: boolean;
  iconOnly?: boolean;
  fill?: boolean;
}) {
  const color = accent ? c.violetLight : c.white;
  return (
    <Pressable
      accessibilityLabel={withCount(label, count)}
      accessibilityRole="button"
      disabled={disabled}
      onPress={onPress}
      hitSlop={3}
      style={({ pressed }) => [
        r.action,
        small && { minHeight: 32, paddingHorizontal: 9 },
        fill && r.flex,
        iconOnly && { paddingHorizontal: 8 },
        accent && r.accent,
        active && r.active,
        disabled && { opacity: 0.48 },
        pressed && { opacity: 0.7 },
      ]}
    >
      {icon && <Glyph name={icon} color={color} size={small ? 16 : 19} />}
      {!iconOnly && <Text style={[r.bold, { color, flexShrink: 1, fontSize: small ? 13 : 14 }]}>{label}</Text>}
      <CountBadge count={count} on={active} />
    </Pressable>
  );
}
export function Segments<K extends string>({
  value,
  choices,
  pick,
  fit,
}: {
  value: K;
  /** Key, text and, where something waits there, how many. */
  choices: readonly (readonly [K, string, number?])[];
  pick: (k: K) => void;
  fit?: boolean;
}) {
  return (
    <View
      accessibilityRole="tablist"
      style={[
        r.inline,
        { borderWidth: 1, borderColor: c.reviewLine, borderRadius: 9, padding: 3, gap: 1, backgroundColor: c.bg },
      ]}
    >
      {choices.map(([k, text, count]) => (
        <Pressable
          key={k}
          accessibilityRole="tab"
          accessibilityLabel={withCount(text, count)}
          aria-selected={k === value}
          accessibilityState={{ selected: k === value }}
          onPress={() => pick(k)}
          style={[fit ? { flexGrow: 1, flexShrink: 1 } : r.flex, r.center, r.segment, k === value && r.active]}
        >
          <Text style={[r.bold, fit && { fontSize: 13 }]}>{text}</Text>
          <CountBadge count={count} on={k === value} />
        </Pressable>
      ))}
    </View>
  );
}
export function Sheet({
  title,
  close,
  children,
  footer,
}: {
  title: string;
  close: () => void;
  children: ReactNode;
  footer?: ReactNode;
}) {
  const phone = useWindowDimensions().width < 700;
  return (
    <Modal transparent visible animationType="fade" onRequestClose={close}>
      <KeyboardAvoidingView
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        style={[r.scrim, phone && { justifyContent: 'flex-end' }]}
      >
        <Pressable accessibilityLabel={title} onPress={close} style={StyleSheet.absoluteFill} />
        <View
          style={[
            r.panel,
            { width: '100%', maxWidth: 560, maxHeight: '94%', padding: phone ? 18 : 24, gap: 16 },
            phone && { borderTopLeftRadius: 24, borderTopRightRadius: 24, paddingBottom: 34 },
          ]}
        >
          {phone && (
            <View style={{ alignSelf: 'center', backgroundColor: c.faint, width: 46, height: 4, borderRadius: 4 }} />
          )}
          <View style={r.inline}>
            <Text style={[r.heading, r.flex]}>{title}</Text>
            <Pressable accessibilityRole="button" accessibilityLabel={title} hitSlop={10} onPress={close}>
              <Glyph name="close" size={24} />
            </Pressable>
          </View>
          <ScrollView contentContainerStyle={{ gap: 12 }} keyboardShouldPersistTaps="handled">
            {children}
          </ScrollView>
          {footer}
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}
export function Choice({
  label,
  value,
  options,
  pick,
}: {
  label: string;
  value: string;
  options: readonly (readonly [string, string])[];
  pick: (value: string) => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={label}
        style={[r.inline, r.field]}
        onPress={() => setOpen(true)}
      >
        <Text style={[r.flex, r.bold]} numberOfLines={1}>
          {options.find(([key]) => key === value)?.[1] ?? label}
        </Text>
        <Glyph name="chevron-down" />
      </Pressable>
      {open && (
        <Sheet title={label} close={() => setOpen(false)}>
          {options.map(([key, text]) => (
            <Pressable
              key={key}
              onPress={() => {
                pick(key);
                setOpen(false);
              }}
              style={[r.item, r.inline, key === value && r.selected]}
            >
              <Text style={[r.bold, r.flex]}>{text}</Text>
              {key === value && <Glyph name="check" color={c.mint} />}
            </Pressable>
          ))}
        </Sheet>
      )}
    </>
  );
}
export const r = StyleSheet.create({
  flex: { flex: 1, minWidth: 0 },
  pane: { minHeight: 0, overflow: 'hidden' },
  paneScroll: { flex: 1, minHeight: 0, ...(Platform.OS==='web' ? {overscrollBehaviorY:'contain'} : {}) },
  center: { justifyContent: 'center', alignItems: 'center' },
  inline: { flexDirection: 'row', alignItems: 'center', gap: 9 },
  wrap: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 8 },
  stack: { gap: 10 },
  panel: {
    backgroundColor: c.review,
    borderRadius: 13,
    borderWidth: 1,
    borderColor: c.reviewLine,
    padding: 16,
    gap: 14,
  },
  item: { backgroundColor: c.bg2, borderRadius: 10, borderWidth: 1, borderColor: c.border2, padding: 13, gap: 8 },
  field: {
    borderWidth: 1,
    borderColor: c.reviewLine,
    borderRadius: 8,
    backgroundColor: c.bg,
    minHeight: 40,
    paddingHorizontal: 11,
    paddingVertical: 8,
  },
  input: {
    borderWidth: 1,
    borderColor: c.reviewLine,
    borderRadius: 8,
    backgroundColor: c.bg,
    minHeight: 40,
    paddingHorizontal: 11,
    paddingVertical: 8,
    color: c.text,
    fontSize: 15,
  },
  action: {
    flexDirection: 'row',
    gap: 6,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 13,
    paddingVertical: 6,
    minHeight: 40,
    maxWidth: '100%',
    borderRadius: 8,
    borderColor: c.reviewLine,
    backgroundColor: c.bg2,
    borderWidth: 1,
  },
  segment: { flexDirection: 'row', gap: 7, borderRadius: 6, minHeight: 33, padding: 5 },
  count: { minWidth: 20, alignItems: 'center', paddingHorizontal: 8, paddingVertical: 2, borderRadius: 99, backgroundColor: c.indigoSoft },
  countOn: { backgroundColor: 'rgba(255,255,255,.18)' },
  countText: { color: c.indigo3, fontSize: 11, fontWeight: '700' },
  active: { backgroundColor: c.violet, borderColor: c.indigo3 },
  accent: { backgroundColor: c.indigoSoft, borderColor: c.violetLine },
  selected: { backgroundColor: c.violetBg, borderColor: c.violetLine },
  title: { color: c.white, fontSize: 29, fontWeight: '900', letterSpacing: -0.8 },
  heading: { color: c.white, fontSize: 21, fontWeight: '800', letterSpacing: -0.45 },
  sub: { fontWeight: '800', color: c.white, fontSize: 16 },
  bold: { color: c.text, fontWeight: '700', fontSize: 14 },
  note: { color: c.muted, fontSize: 13, lineHeight: 18 },
  eyebrow: { color: c.muted, fontWeight: '800', fontSize: 11, textTransform: 'uppercase', letterSpacing: 1 },
  amount: { fontVariant: ['tabular-nums'], fontWeight: '800', color: c.text, fontSize: 15 },
  line: { borderTopColor: c.border2, borderTopWidth: 1, paddingTop: 12 },
  bank: { width: 27, height: 27, borderRadius: 7, justifyContent: 'center', alignItems: 'center' },
  scrim: { flex: 1, backgroundColor: 'rgba(1,4,12,.82)', alignItems: 'center', justifyContent: 'center' },
});
