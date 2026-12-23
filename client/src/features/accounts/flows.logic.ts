import type { Transaction } from '@/domain/types';

export type FlowMode = 'document' | 'bank' | 'register' | 'title' | 'party' | 'payee' | 'source' | 'target';
export function flowRows(
  rows: readonly Transaction[],
  mode: FlowMode,
  accounts: ReadonlyMap<string, string>,
  unknown: string,
) {
  const ids = new Set(rows.map((r) => r.id));
  const groups = new Map<
    string,
    {
      key: string;
      title: string;
      amount: number;
      items: { tx: Transaction; direction: string; from: string; to: string }[];
    }
  >();
  for (const tx of rows) {
    const incoming = tx.inflow > 0;
    if (incoming && tx.peerId && ids.has(tx.peerId)) continue;
    const account = accounts.get(tx.accountId) ?? unknown;
    const party = tx.transferAccountId
      ? (accounts.get(tx.transferAccountId) ?? unknown)
      : tx.payee || tx.counterpartyName || unknown;
    const from = incoming ? party : account;
    const to = incoming ? account : party;
    const keyPart =
      mode === 'document'
        ? (tx.documentKey ?? tx.id)
        : mode === 'bank'
          ? (tx.accountKey ?? tx.id)
          : mode === 'party'
            ? (tx.counterpartyKey ?? tx.payeeId ?? tx.id)
            : mode === 'payee'
              ? (tx.payeeId ?? tx.id)
              : mode === 'source'
                ? from
                : mode === 'target'
                  ? to
                  : tx.id;
    const key = JSON.stringify([incoming, tx.transferAccountId ? [from, to] : null, keyPart]);
    const title = tx.transferAccountId
      ? from + ' → ' + to
      : ['party', 'bank', 'document'].includes(mode)
        ? tx.counterpartyName || party
        : mode === 'source'
          ? from
          : mode === 'target'
            ? to
            : party;
    const group = groups.get(key) ?? { key, title, amount: 0, items: [] };
    group.items.push({ tx, from, to, direction: from + ' → ' + to });
    group.amount += tx.inflow - tx.outflow;
    groups.set(key, group);
  }
  return [...groups.values()];
}
