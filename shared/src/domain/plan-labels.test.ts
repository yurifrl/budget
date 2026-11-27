import { describe, expect, test } from 'bun:test';

import { effectiveAccountId, effectivePersonId } from './plan-labels';

describe('effectiveAccountId', () => {
  test("a category's own label wins over its group's", () => {
    expect(effectiveAccountId({ accountId: 'a-own' }, { accountId: 'a-group' })).toBe('a-own');
  });

  test('a category without its own label is labelled through its group', () => {
    expect(effectiveAccountId({ accountId: null }, { accountId: 'a-group' })).toBe('a-group');
  });

  test('unlabelled everywhere is null', () => {
    expect(effectiveAccountId({ accountId: null }, { accountId: null })).toBeNull();
  });

  test('no group to inherit from keeps the own label, else null', () => {
    expect(effectiveAccountId({ accountId: 'a-own' })).toBe('a-own');
    expect(effectiveAccountId({ accountId: null })).toBeNull();
    expect(effectiveAccountId({ accountId: null }, null)).toBeNull();
  });

  test('absent fields count as no label (a row from an older backup)', () => {
    expect(effectiveAccountId({}, {})).toBeNull();
    expect(effectiveAccountId({ accountId: 'a-own' }, {})).toBe('a-own');
  });
});

describe('effectivePersonId', () => {
  test("a category's person is its own; a group carries none to inherit", () => {
    expect(effectivePersonId({ userId: 'u-1' })).toBe('u-1');
    expect(effectivePersonId({ userId: null })).toBeNull();
  });

  test('an absent field means Shared', () => {
    expect(effectivePersonId({})).toBeNull();
  });
});
