import { describe, expect, test } from 'bun:test';

import {
  CATEGORIZE_VIEWS,
  categorizeReturnHref,
  categorizeTabCounts,
  emptyTabNote,
  viewFromPath,
  viewHref,
} from './tabs.logic';

describe('viewFromPath', () => {
  test('the page root is Bundles, with or without a trailing slash or query', () => {
    expect(viewFromPath('/categorize')).toBe('bundles');
    expect(viewFromPath('/categorize/')).toBe('bundles');
    expect(viewFromPath('/categorize?x=1')).toBe('bundles');
  });

  test('each sub-path names its tab', () => {
    expect(viewFromPath('/categorize/one')).toBe('one');
    expect(viewFromPath('/categorize/transfers')).toBe('transfers');
    expect(viewFromPath('/categorize/transfers?with=abc')).toBe('transfers');
    expect(viewFromPath('/categorize/none/')).toBe('none');
  });

  test('an unknown sub-path or another page names no tab', () => {
    expect(viewFromPath('/categorize/bundles')).toBeNull();
    expect(viewFromPath('/categorize/one/two')).toBeNull();
    expect(viewFromPath('/categorized')).toBeNull();
    expect(viewFromPath('/plan')).toBeNull();
  });
});

describe('viewHref', () => {
  test('round-trips every tab through viewFromPath', () => {
    for (const view of CATEGORIZE_VIEWS) expect(viewFromPath(viewHref(view))).toBe(view);
  });

  test('every tab has its plain URL', () => {
    expect(viewHref('transfers')).toBe('/categorize/transfers');
    expect(viewHref('none')).toBe('/categorize/none');
    expect(viewHref('bundles')).toBe('/categorize');
  });
});

describe('categorizeTabCounts', () => {
  test('each tab counts what it lists; Transfers and None count payees and waiting transactions', () => {
    expect(
      categorizeTabCounts({
        bundled: 120,
        queueLeft: 480,
        none: { payees: 12, transactions: 360 },
        transferPayees: { payees: 4, transactions: 7 },
      }),
    ).toEqual({
      bundles: 120,
      one: 480,
      transfers: { payees: 4, transactions: 7 },
      none: { payees: 12, transactions: 360 },
    });
  });
});

describe('categorizeReturnHref', () => {
  test('Stay returns to the tab the person left', () => {
    expect(categorizeReturnHref('/categorize/none')).toBe('/categorize/none');
    expect(categorizeReturnHref('/categorize/one')).toBe('/categorize/one');
    expect(categorizeReturnHref('/categorize')).toBe('/categorize');
  });

  test('Transfers returns to itself without any account query', () => {
    expect(categorizeReturnHref('/categorize/transfers?with=acc-1')).toBe('/categorize/transfers');
  });

  test('an unknown path is Bundles', () => {
    expect(categorizeReturnHref('/categorize/nope')).toBe('/categorize');
  });
});

describe('emptyTabNote', () => {
  const transfers = (payees: number, transactions: number) => ({ payees, transactions });

  test('an empty queue with transfers waiting points at the Transfers tab, on every category tab', () => {
    for (const view of ['bundles', 'one', 'none'] as const) {
      expect(emptyTabNote(view, { queueLeft: 0, transfers: transfers(2, 3) })).toBe(
        'Nothing left to categorize. 2 payees / 3 transactions in the Transfers tab.',
      );
    }
    expect(emptyTabNote('bundles', { queueLeft: 0, transfers: transfers(1, 1) })).toBe(
      'Nothing left to categorize. 1 payee / 1 transaction in the Transfers tab.',
    );
  });

  test('nothing left at all', () => {
    expect(emptyTabNote('bundles', { queueLeft: 0, transfers: transfers(0, 0) })).toBe('Nothing left to categorize.');
    expect(emptyTabNote('none', { queueLeft: 0, transfers: transfers(0, 0) })).toBe('Nothing left to categorize.');
    expect(emptyTabNote('one', { queueLeft: 0, transfers: transfers(0, 0) })).toBe('All done. Nothing left to categorize.');
  });

  test('rows left, but none for this tab', () => {
    expect(emptyTabNote('bundles', { queueLeft: 5, transfers: transfers(1, 2) })).toBe(
      'No bundles at this threshold. The rest is in One by one and None.',
    );
    expect(emptyTabNote('none', { queueLeft: 5, transfers: transfers(0, 0) })).toBe('Every transaction left has a suggestion.');
  });
});
