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

  test('Transfers carries its account; the other tabs never do', () => {
    expect(viewHref('transfers', 'a b')).toBe('/categorize/transfers?with=a%20b');
    expect(viewHref('transfers', null)).toBe('/categorize/transfers');
    expect(viewHref('none', 'abc')).toBe('/categorize/none');
    expect(viewHref('bundles', 'abc')).toBe('/categorize');
  });
});

describe('categorizeTabCounts', () => {
  test('each tab counts what it lists; a transfer tab adds both kinds of question', () => {
    expect(
      categorizeTabCounts({ bundled: 120, queueLeft: 480, manual: 360, transferAnswers: 4, matcherSuggestions: 3 }),
    ).toEqual({ bundles: 120, one: 480, transfers: 7, none: 360 });
  });
});

describe('categorizeReturnHref', () => {
  test('Stay returns to the tab the person left', () => {
    expect(categorizeReturnHref('/categorize/none', null)).toBe('/categorize/none');
    expect(categorizeReturnHref('/categorize/one', undefined)).toBe('/categorize/one');
    expect(categorizeReturnHref('/categorize', null)).toBe('/categorize');
  });

  test('on Transfers, with its account', () => {
    expect(categorizeReturnHref('/categorize/transfers', 'acc-1')).toBe('/categorize/transfers?with=acc-1');
    expect(categorizeReturnHref('/categorize/transfers', null)).toBe('/categorize/transfers');
  });

  test('an account never leaks into another tab; an unknown path is Bundles', () => {
    expect(categorizeReturnHref('/categorize/none', 'acc-1')).toBe('/categorize/none');
    expect(categorizeReturnHref('/categorize/nope', null)).toBe('/categorize');
  });
});

describe('emptyTabNote', () => {
  test('an empty queue with transfers waiting points at the Transfers tab, on every category tab', () => {
    for (const view of ['bundles', 'one', 'none'] as const) {
      expect(emptyTabNote(view, { queueLeft: 0, transfers: 3 })).toBe(
        'Nothing left to categorize. 3 transfers wait in the Transfers tab.',
      );
    }
    expect(emptyTabNote('bundles', { queueLeft: 0, transfers: 1 })).toBe(
      'Nothing left to categorize. 1 transfer waits in the Transfers tab.',
    );
  });

  test('nothing left at all', () => {
    expect(emptyTabNote('bundles', { queueLeft: 0, transfers: 0 })).toBe('Nothing left to categorize.');
    expect(emptyTabNote('none', { queueLeft: 0, transfers: 0 })).toBe('Nothing left to categorize.');
    expect(emptyTabNote('one', { queueLeft: 0, transfers: 0 })).toBe('All done. Nothing left to categorize.');
  });

  test('rows left, but none for this tab', () => {
    expect(emptyTabNote('bundles', { queueLeft: 5, transfers: 2 })).toBe(
      'No bundles at this threshold. The rest is in One by one and None.',
    );
    expect(emptyTabNote('none', { queueLeft: 5, transfers: 0 })).toBe('Every transaction left has a suggestion.');
  });
});
