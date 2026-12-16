/**
 * One source card's state: the account picked ("Transfer with"), the rows left
 * out, whether the rows are shown, and the two answers (Assign, Not transfers),
 * each ONE request through the transfers feature (its toast carries the Undo).
 */

import { useState } from 'react';

import type { TransfersState } from '@/features/transfers';

import { includedRows, type TransferSourceView } from './transferSources.logic';

export function useSourceCard({
  source,
  targets,
  initial,
  actions,
}: {
  source: TransferSourceView;
  targets: readonly { id: string; name: string }[];
  /** The account picked at first (the one the rows name), or none. */
  initial: string | null;
  actions: Pick<TransfersState, 'assign' | 'dismiss'>;
}) {
  const [target, setTarget] = useState<string | null>(initial);
  const [leftOut, setLeftOut] = useState<ReadonlySet<string>>(new Set());
  const [expanded, setExpanded] = useState(false);
  const [busy, setBusy] = useState(false);
  const rows = includedRows(source, leftOut);
  const account = targets.find((a) => a.id === target) ?? null;

  const run = async (work: () => Promise<boolean>) => {
    setBusy(true);
    try {
      await work();
    } finally {
      setBusy(false);
    }
  };

  return {
    target: account?.id ?? null,
    pick: setTarget,
    rows,
    leftOut,
    toggleRow: (id: string) =>
      setLeftOut((prev) => {
        const next = new Set(prev);
        if (!next.delete(id)) next.add(id);
        return next;
      }),
    expanded,
    toggleExpanded: () => setExpanded((open) => !open),
    busy,
    canAssign: account !== null && rows.length > 0 && !busy,
    assign: () =>
      account &&
      run(() =>
        actions.assign({
          rows: rows.map((row) => ({ transaction_id: row.transaction_id })),
          accountId: account.id,
          accountName: account.name,
          rule: source.rule,
        }),
      ),
    dismiss: () => run(() => actions.dismiss(rows.map((row) => row.transaction_id))),
  };
}
