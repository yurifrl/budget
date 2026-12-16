import { describe, expect, test } from 'bun:test';

import { pruneSelection, selectRange } from '@/domain/rowSelection';

import type { TransferItem } from './transfer.logic';
import {
  bulkTransferOffer,
  matcherBulkLinkable,
  pickId,
  picksTotalCents,
  transferBulkPlan,
  transferHideIds,
  transferPicks,
  type MatcherPickRow,
} from './transferSelection.logic';

const jev = (id: string, amount = -10_000): TransferItem =>
  ({ transaction_id: id, amount, transferAccountId: `acct-${id}`, payee: 'P' }) as TransferItem;
const link = (id: string) => ({ transaction_id: id, other_id: `${id}-other` }) as unknown as MatcherPickRow['link'];
const matcher = (id: string, over: Partial<MatcherPickRow> = {}): MatcherPickRow => ({
  id,
  link: link(id),
  dismissIds: [id, `${id}-other`],
  needsConfirm: false,
  amount: 500,
  from: { account_name: 'A' },
  ...over,
});

describe('transferPicks', () => {
  test('draw order: the matcher cards first, then Jev cards, row by row, ids per kind', () => {
    const picks = transferPicks(
      [{ rows: [matcher('m1'), matcher('m2')] }, { rows: [matcher('m3')] }],
      [{ items: [jev('j1')] }, { items: [jev('j2'), jev('j3')] }],
    );
    expect(picks.map((p) => p.id)).toEqual([
      'match:m1',
      'match:m2',
      'match:m3',
      'jev:j1',
      'jev:j2',
      'jev:j3',
    ]);
  });
  test('the same transaction as both kinds gets two ids', () => {
    expect(pickId.matcher('t1')).not.toBe(pickId.jev('t1'));
  });
  test('a shift range runs across cards and kinds', () => {
    const picks = transferPicks([{ rows: [matcher('m1')] }, { rows: [matcher('m2')] }], [{ items: [jev('j1')] }]);
    expect([...selectRange(new Set(), picks, 'match:m1', 'jev:j1')].sort()).toEqual(['jev:j1', 'match:m1', 'match:m2']);
  });
  test('a row answered under another account sub-tab leaves the selection when the list is re-read', () => {
    const before = transferPicks([{ rows: [matcher('m1')] }], [{ items: [jev('j1')] }]);
    const after = before.filter((p) => p.id !== 'jev:j1');
    expect([...pruneSelection(new Set(['jev:j1', 'match:m1']), after)]).toEqual(['match:m1']);
  });
});

describe('transferBulkPlan', () => {
  const picksOf = (rows: MatcherPickRow[], items: TransferItem[]) => transferPicks([{ rows }], [{ items }]);

  test('Jev only: every action is on, Not a transfer counts what cannot be undone', () => {
    const plan = transferBulkPlan(picksOf([], [jev('j1'), jev('j2')]));
    expect(plan.count).toBe(2);
    expect(plan.accept.jev.map((i) => i.transaction_id)).toEqual(['j1', 'j2']);
    expect(plan.accept.blocked).toBe(0);
    expect(plan.refuse.irreversible).toBe(2);
    expect(bulkTransferOffer(plan)).toEqual({ acceptBlocked: 0, leaveOffered: true, leaveBlocked: 0 });
  });

  test('matcher only: Accept links the sure pairs, Leave is not offered, Not a transfer is undoable', () => {
    const plan = transferBulkPlan(picksOf([matcher('m1'), matcher('m2')], []));
    expect(plan.accept.links).toHaveLength(2);
    expect(plan.accept.matcherIds).toEqual(['m1', 'm2']);
    expect(plan.refuse.irreversible).toBe(0);
    expect(plan.refuse.dismissIds).toEqual(['m1', 'm1-other', 'm2', 'm2-other']);
    expect(bulkTransferOffer(plan)).toEqual({ acceptBlocked: 0, leaveOffered: false, leaveBlocked: 0 });
  });

  test('a row that needs "Choose match" (or an account rule flags) blocks Accept for the whole selection', () => {
    const plan = transferBulkPlan(
      picksOf([matcher('m1'), matcher('m2', { link: null }), matcher('m3', { needsConfirm: true })], [jev('j1')]),
    );
    expect(plan.accept.blocked).toBe(2);
    expect(bulkTransferOffer(plan).acceptBlocked).toBe(2);
    expect(matcherBulkLinkable(matcher('m2', { link: null }))).toBe(false);
  });

  test('mixed: Leave is shown but off, with the number of matcher rows in the way', () => {
    const plan = transferBulkPlan(picksOf([matcher('m1')], [jev('j1'), jev('j2')]));
    expect(bulkTransferOffer(plan)).toEqual({ acceptBlocked: 0, leaveOffered: true, leaveBlocked: 1 });
    expect(plan.refuse.irreversible).toBe(2);
    expect(plan.refuse.matcherIds).toEqual(['m1']);
  });

  test('shared legs are dismissed once', () => {
    const plan = transferBulkPlan(picksOf([matcher('m1'), matcher('m2', { dismissIds: ['m1-other', 'm2'] })], []));
    expect(plan.refuse.dismissIds).toEqual(['m1', 'm1-other', 'm2']);
  });

  test('nothing selected offers nothing to do', () => {
    const plan = transferBulkPlan([]);
    expect(plan.count).toBe(0);
    expect(bulkTransferOffer(plan)).toEqual({ acceptBlocked: 0, leaveOffered: false, leaveBlocked: 0 });
  });
});

describe('picksTotalCents / transferHideIds', () => {
  test('Jev milliunits to cents, a matcher outflow negative, an inflow positive', () => {
    const picks = transferPicks(
      [{ rows: [matcher('m1', { amount: 500 }), matcher('m2', { amount: 300, from: null })] }],
      [{ items: [jev('j1', -10_000)] }],
    );
    expect(picksTotalCents(picks)).toBe(-500 + 300 - 1000);
  });
  test('hide ids: Jev by transaction, the matcher by row, once each', () => {
    expect(transferHideIds([jev('a'), jev('b')], ['b', 'c'])).toEqual(['a', 'b', 'c']);
  });
});
