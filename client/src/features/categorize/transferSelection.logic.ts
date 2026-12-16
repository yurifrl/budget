/**
 * Multi-select on the Transfers tab: the rows as drawn (the matcher's cards
 * first, then Jev's, row by row), and what each bulk action does to a mixed
 * selection. The two kinds stay two kinds:
 *
 * - Accept: a Jev answer is linked to the account it names; a matcher pair is
 *   linked only when it needs no choice of its own (one sure other side, no
 *   account rule flagging it). A row that needs "Choose match" blocks it.
 * - Not a transfer: both kinds have it. A matcher pair is dismissed (Undo
 *   brings it back); a Jev answer is refused, and the server has no way to
 *   take a refusal back, so the bar asks first and says how many it cannot undo.
 * - Leave uncategorized: Jev's answers only (the "Skip" of a single row: the
 *   strip, nothing sent until Done). A matcher row blocks it.
 *
 * An action is offered for the whole selection or not at all: a blocked action
 * is disabled and the bar says why, so it never acts on part of what is ticked.
 */

import type { TransferLinkInput } from '@/budget/data/api';
import { milliToCents } from '@/budget/data/mapping';

import type { TransferItem } from './transfer.logic';

/** The matcher row facts the bulk rules need (the transfers feature's `ReviewRow`). */
export interface MatcherPickRow {
  id: string;
  link: TransferLinkInput | null;
  dismissIds: readonly string[];
  needsConfirm: boolean;
  /** Absolute amount, cents. */
  amount: number;
  /** Set when the row is the outflow of its pair. */
  from: unknown;
}

export type TransferPick =
  | { kind: 'matcher'; id: string; row: MatcherPickRow }
  | { kind: 'jev'; id: string; item: TransferItem };

/** Selection ids are per kind: a row can be both a matcher suggestion and a Jev answer. */
export const pickId = {
  matcher: (rowId: string) => `match:${rowId}`,
  jev: (transactionId: string) => `jev:${transactionId}`,
};

/** Every selectable row in the order the tab draws it: matcher cards, then Jev's cards. */
export function transferPicks(
  pairs: readonly { rows: readonly MatcherPickRow[] }[],
  groups: readonly { items: readonly TransferItem[] }[],
): TransferPick[] {
  return [
    ...pairs.flatMap((pair) => pair.rows.map((row) => ({ kind: 'matcher' as const, id: pickId.matcher(row.id), row }))),
    ...groups.flatMap((group) =>
      group.items.map((item) => ({ kind: 'jev' as const, id: pickId.jev(item.transaction_id), item })),
    ),
  ];
}

/** A matcher row that can be linked in bulk: one sure other side, nothing to confirm. */
export function matcherBulkLinkable(row: Pick<MatcherPickRow, 'link' | 'needsConfirm'>): boolean {
  return row.link !== null && !row.needsConfirm;
}

export interface TransferBulkPlan {
  count: number;
  accept: {
    jev: TransferItem[];
    links: TransferLinkInput[];
    /** Matcher rows linked (hidden while the request runs). */
    matcherIds: string[];
    /** Selected matcher rows that need a choice of their own: Accept is off while any is ticked. */
    blocked: number;
  };
  refuse: {
    jev: TransferItem[];
    /** The rows the matcher's "not a transfer" marks (both legs of a sure pair). */
    dismissIds: string[];
    matcherIds: string[];
    /** Jev's refusals: recorded for good, no Undo. */
    irreversible: number;
  };
  leave: {
    jev: TransferItem[];
    /** Selected matcher rows: Leave is Jev's only. */
    blocked: number;
  };
}

export function transferBulkPlan(picks: readonly TransferPick[]): TransferBulkPlan {
  const jev = picks.flatMap((p) => (p.kind === 'jev' ? [p.item] : []));
  const matcher = picks.flatMap((p) => (p.kind === 'matcher' ? [p.row] : []));
  const linkable = matcher.filter(matcherBulkLinkable);
  return {
    count: picks.length,
    accept: {
      jev,
      links: linkable.flatMap((row) => (row.link ? [row.link] : [])),
      matcherIds: linkable.map((row) => row.id),
      blocked: matcher.length - linkable.length,
    },
    refuse: {
      jev,
      dismissIds: [...new Set(matcher.flatMap((row) => row.dismissIds))],
      matcherIds: matcher.map((row) => row.id),
      irreversible: jev.length,
    },
    leave: { jev, blocked: matcher.length },
  };
}

/** The selection's signed total, in cents (a Jev amount is milliunits, a matcher row absolute cents). */
export function picksTotalCents(picks: readonly TransferPick[]): number {
  return picks.reduce(
    (sum, p) => sum + (p.kind === 'jev' ? milliToCents(p.item.amount) : p.row.from ? -p.row.amount : p.row.amount),
    0,
  );
}

/** Ids hidden while a bulk action runs: Jev's by transaction, the matcher's by its row (its subject transaction). */
export function transferHideIds(jev: readonly TransferItem[], matcherIds: readonly string[]): string[] {
  return [...new Set([...jev.map((item) => item.transaction_id), ...matcherIds])];
}

/**
 * What the bar offers for this selection. An action is for every ticked row
 * or none: Accept is off while a ticked matcher row needs its own choice;
 * Leave uncategorized (Jev's only) is not shown for matcher rows alone and is
 * off while any is ticked; Not a transfer is always on.
 */
export function bulkTransferOffer(plan: TransferBulkPlan): {
  acceptBlocked: number;
  leaveOffered: boolean;
  leaveBlocked: number;
} {
  return {
    acceptBlocked: plan.accept.blocked,
    leaveOffered: plan.leave.jev.length > 0,
    leaveBlocked: plan.leave.jev.length > 0 ? plan.leave.blocked : 0,
  };
}
