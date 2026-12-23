import { useMemo, useState } from 'react';
import { FlatList, Pressable, StyleSheet, Text, View } from 'react-native';
import { useRouter } from 'expo-router';
import type { Budget, Transaction } from '@/domain/types';
import { colors } from '@/ui/theme';
import { useMoneyFormat } from '@/ui/moneyFormat';
import { flowRows, type FlowMode } from './flows.logic';
import { t } from './i18n';

export function FlowOptions({ mode, change }: { mode: FlowMode; change: (m: FlowMode) => void }) {
  const options = {
    title: t('flow.title'),
    party: t('flow.party'),
    source: t('flow.source'),
    target: t('flow.target'),
    payee: t('flow.payee'),
    register: t('flow.register'),
  };
  return (
    <View style={s.options}>
      {(['title', 'party', 'register'] as const).map((k) => (
        <Pressable
          key={k}
          accessibilityRole="button"
          onPress={() => change(k)}
          style={[s.button, (mode === k || (k === 'party' && mode !== 'title' && mode !== 'register')) && s.active]}
        >
          <Text style={s.text}>{k === 'party' ? t('flow.group') : options[k]}</Text>
        </Pressable>
      ))}
      {mode !== 'register' && mode !== 'title' && (
        <View style={s.options}>
          {(['party', 'payee', 'source', 'target'] as const).map((k) => (
            <Pressable
              key={k}
              accessibilityRole="button"
              onPress={() => change(k)}
              style={[s.button, mode === k && s.selected]}
            >
              <Text style={s.text}>{options[k]}</Text>
            </Pressable>
          ))}
        </View>
      )}
    </View>
  );
}
export function FlowRegister({
  budget,
  rows,
  mode,
  selected,
  toggle,
  edit,
}: {
  budget: Budget;
  rows: Transaction[];
  mode: FlowMode;
  selected: ReadonlySet<string>;
  toggle: (id: string) => void;
  edit: (tx: Transaction) => void;
}) {
  const { formatMoney, formatDate } = useMoneyFormat();
  const router = useRouter();
  const [open, setOpen] = useState('');
  const [detail, setDetail] = useState('');
  const accounts = useMemo(() => new Map(budget.accounts.map((a) => [a.id, a.name])), [budget.accounts]);
  const categories = useMemo(() => new Map(budget.categories.map((a) => [a.id, a.name])), [budget.categories]);
  const data = useMemo(() => flowRows(rows, mode, accounts, t('flow.unknown')), [rows, mode, accounts]);
  const grouped = mode !== 'title';
  const visible = data.flatMap((group) => [
    ...(grouped ? [{ key: group.key, group, entry: null }] : []),
    ...(!grouped || open === group.key ? group.items.map((entry) => ({ key: entry.tx.id, entry, group })) : []),
  ]);
  return (
    <FlatList
      style={s.list}
      data={visible}
      keyExtractor={(i) => i.key}
      renderItem={({ item: { group, entry } }) => {
        if (!entry)
          return (
            <Pressable
              style={[s.row, s.group]}
              accessibilityRole="button"
              onPress={() => setOpen(open === group.key ? '' : group.key)}
            >
              <Text style={[s.text, s.fill]}>
                {open === group.key ? '⌄' : '›'} {group.title} · {group.items.length}
              </Text>
              <Text style={s.text}>{formatMoney(group.amount)}</Text>
            </Pressable>
          );
        const { tx, direction } = entry;
        const source = tx.bankText || tx.payee;
        return (
          <View style={(selected.has(tx.id) || detail === tx.id) && s.selected}>
            <View style={s.row}>
              <Pressable
                style={s.button}
                accessibilityRole="checkbox"
                accessibilityState={{ checked: selected.has(tx.id) }}
                accessibilityLabel={direction}
                onPress={() => toggle(tx.id)}
              >
                <Text style={s.text}>{selected.has(tx.id) ? '☑' : '☐'}</Text>
              </Pressable>
              <Pressable style={s.fill} onPress={() => setDetail(detail === tx.id ? '' : tx.id)}>
                <Text style={s.text}>{direction}</Text>
                <Text style={s.muted}>
                  {formatDate(tx.date)} · {categories.get(tx.categoryId ?? '') ?? (tx.memo || t('flow.blank'))}
                </Text>
              </Pressable>
              <Text style={[s.text, !!tx.inflow && !tx.transferAccountId && s.incoming]}>
                {formatMoney(tx.transferAccountId ? tx.outflow + tx.inflow : tx.inflow - tx.outflow)}
              </Text>
            </View>
            {detail === tx.id && (
              <View style={s.options}>
                <Text style={s.muted}>{source}</Text>
                {source && !tx.transferAccountId ? (
                  <Pressable
                    style={s.button}
                    onPress={() => router.push({ pathname: '/categorize', params: { source } } as never)}
                  >
                    <Text style={s.text}>{t('flow.rule')}</Text>
                  </Pressable>
                ) : null}
                <Pressable style={s.button} onPress={() => edit(tx)}>
                  <Text style={s.text}>{t('flow.edit')}</Text>
                </Pressable>
              </View>
            )}
          </View>
        );
      }}
    />
  );
}
const s = StyleSheet.create({
  list: { flex: 1, backgroundColor: colors.bg },
  options: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, padding: 6, alignItems: 'center' },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    padding: 10,
    borderBottomWidth: 1,
    borderColor: colors.border2,
  },
  button: { padding: 10, backgroundColor: colors.card2, borderRadius: 8 },
  active: { backgroundColor: colors.indigo },
  selected: { backgroundColor: colors.indigoSoft },
  group: { backgroundColor: colors.card2 },
  text: { fontWeight: '600', color: colors.text },
  muted: { color: colors.muted, fontSize: 12 },
  fill: { flex: 1 },
  incoming: { color: colors.greenPillFg },
});
