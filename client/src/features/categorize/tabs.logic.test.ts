import { describe, expect, test } from 'bun:test';

import { CATEGORIZE_VIEWS, categorizeTabCounts, viewFromPath, viewHref } from './tabs.logic';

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
