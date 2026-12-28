import { describe, expect, test } from 'bun:test';

import { connectionsInView, lastSyncText, splitSyncable, type SyncBank, syncResultText, syncStatusLines } from './accountSync.logic';

const OLD = '2026-12-01T10:00:00.000Z';
const NEW = '2026-12-20T10:00:00.000Z';

const stamp = (iso: string) => `<${iso}>`;
const row = (id: string, connection_id: string | null) => ({ id, connection_id, institution: null });
const bank = (name: string, over: Partial<SyncBank> = {}): SyncBank => ({
  id: name,
  externalId: `item-${name}`,
  name,
  tone: 'ok',
  statusLabel: 'Synced',
  canSync: true,
  needsReauth: false,
  lastSyncedAt: NEW,
  ...over,
});

describe('connectionsInView', () => {
  const rows = [row('a1', 'c1'), row('a2', 'c1'), row('a3', 'c2'), row('a4', null), row('a5', 'gone')];
  const connections = [{ id: 'c1' }, { id: 'c2' }, { id: 'c3' }];
  const ids = (selected: string | null) => connectionsInView(rows, connections, selected).map((v) => v.connection.id);

  test('All Accounts: each linked connection once, never one with no account here', () => {
    expect(ids(null)).toEqual(['c1', 'c2']);
  });
  test('one account: only its own connection', () => {
    expect(ids('a3')).toEqual(['c2']);
  });
  test('unlinked account, unknown connection, no links: nothing', () => {
    expect(ids('a4')).toEqual([]);
    expect(ids('a5')).toEqual([]);
    expect(connectionsInView([row('a4', null)], connections, null)).toEqual([]);
  });
});

test('splitSyncable keeps the banks that need the user out of the run', () => {
  const { syncable, skipped } = splitSyncable([bank('ok'), bank('reauth', { canSync: false }), bank('ok2')]);
  expect(syncable.map((b) => b.name)).toEqual(['ok', 'ok2']);
  expect(skipped.map((b) => b.name)).toEqual(['reauth']);
});

describe('lastSyncText', () => {
  test('one bank', () => {
    expect(lastSyncText([bank('A')], stamp)).toBe(`Last sync: ${stamp(NEW)}`);
    expect(lastSyncText([bank('A', { lastSyncedAt: null })], stamp)).toBe('Never synced');
  });
  test('several banks show the oldest, compared as instants and not as text', () => {
    expect(lastSyncText([bank('A'), bank('B', { lastSyncedAt: OLD })], stamp)).toBe(`Last sync: ${stamp(OLD)} · 2 banks`);
    const earlier = '2026-12-20T12:00:00+03:00';
    expect(lastSyncText([bank('A'), bank('B', { lastSyncedAt: earlier })], stamp)).toBe(`Last sync: ${stamp(earlier)} · 2 banks`);
  });
  test('a never-synced bank is not hidden behind the others', () => {
    expect(lastSyncText([bank('A'), bank('B', { lastSyncedAt: null })], stamp)).toBe('1 of 2 banks never synced');
  });
});

describe('syncStatusLines', () => {
  test('one bank always shows its status', () => {
    expect(syncStatusLines([bank('A')])).toEqual([{ tone: 'ok', text: 'A · Synced' }]);
  });
  test('several banks: one line when all are fine, else only the problems', () => {
    expect(syncStatusLines([bank('A'), bank('B')])).toEqual([{ tone: 'ok', text: 'Synced' }]);
    expect(syncStatusLines([bank('A'), bank('B', { tone: 'bad' })]).map((l) => l.tone)).toEqual(['bad']);
  });
});

describe('syncResultText', () => {
  test('one bank: its own message', () => {
    expect(syncResultText([{ bank: 'A', kind: 'error', text: 'Reconnect your bank' }], [])).toBe('Reconnect your bank');
  });
  test('several: failures first, by bank name, then the skipped', () => {
    const text = syncResultText(
      [
        { bank: 'A', kind: 'report', text: 'Done' },
        { bank: 'B', kind: 'error', text: 'Failed' },
      ],
      [bank('C', { statusLabel: 'Action needed' })],
    );
    expect(text).toBe('B: Failed\nA: Done\nC: skipped (Action needed)');
  });
});
