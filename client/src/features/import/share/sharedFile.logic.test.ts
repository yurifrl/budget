import { describe, expect, test } from 'bun:test';

import { sharedFileStep } from './sharedFile.logic';

const base = { pending: true, tried: false, pathname: '/', activeBudgetId: null, budgets: undefined };
const one = [{ id: 'a', archived_at: null }];

describe('sharedFileStep', () => {
  test('nothing waiting, or already on the import page: stay', () => {
    expect(sharedFileStep({ ...base, pending: false })).toEqual({ kind: 'wait' });
    expect(sharedFileStep({ ...base, pathname: '/import' })).toEqual({ kind: 'wait' });
  });

  test('a file that outlived the sign-in page goes to the import page', () => {
    expect(sharedFileStep(base)).toEqual({ kind: 'go' });
    expect(sharedFileStep({ ...base, pathname: '/plan', activeBudgetId: 'a' })).toEqual({ kind: 'go' });
  });

  test('sent home with one budget: open it (archived ones do not count)', () => {
    const budgets = [...one, { id: 'old', archived_at: '2026-01-01' }];
    expect(sharedFileStep({ ...base, tried: true, budgets })).toEqual({ kind: 'open-budget', budgetId: 'a' });
  });

  test('sent home with several, or none, or while they load: wait for the person', () => {
    expect(sharedFileStep({ ...base, tried: true, budgets: [...one, { id: 'b' }] })).toEqual({ kind: 'wait' });
    expect(sharedFileStep({ ...base, tried: true, budgets: [] })).toEqual({ kind: 'wait' });
    expect(sharedFileStep({ ...base, tried: true })).toEqual({ kind: 'wait' });
  });

  test('once a budget opens and its first page shows, the file follows', () => {
    // Still home between the pick and the push: going now would be overtaken.
    expect(sharedFileStep({ ...base, tried: true, activeBudgetId: 'b', budgets: one })).toEqual({ kind: 'wait' });
    expect(sharedFileStep({ ...base, tried: true, activeBudgetId: 'b', pathname: '/overview' })).toEqual({ kind: 'go' });
  });

  test('a page outside any budget does not pull the person around', () => {
    expect(sharedFileStep({ ...base, tried: true, pathname: '/profile' })).toEqual({ kind: 'wait' });
  });
});
