/**
 * Pure rules of the Accounts screen's Sync button: which banks the view
 * covers, which of them a "Sync all" can ask, and the lines shown beside the
 * button and after a run.
 */

import type { AccountRow } from '@/budget/data/rows';
import { t } from './i18n';

/** One bank behind the view, in the screen's own terms (the hook maps the connection row). */
export interface SyncBank {
  id: string;
  /** The provider's item id (the reconnect route needs it). */
  externalId: string;
  name: string;
  tone: 'ok' | 'warn' | 'bad' | 'off';
  statusLabel: string;
  /** False when the bank needs the user first (new sign-in, paused, disconnected). */
  canSync: boolean;
  needsReauth: boolean;
  lastSyncedAt: string | null;
}

type LinkRow = Pick<AccountRow, 'id' | 'connection_id' | 'institution'>;

/**
 * Distinct connections behind the view, each with the first account that links
 * it: the selected account's, or every linked account's (null = All Accounts).
 */
export function connectionsInView<C extends { id: string }>(
  accounts: readonly LinkRow[],
  connections: readonly C[],
  selectedAccountId: string | null,
): { connection: C; account: LinkRow }[] {
  const found = new Map<string, { connection: C; account: LinkRow }>();
  for (const account of accounts) {
    if (selectedAccountId != null && account.id !== selectedAccountId) continue;
    if (account.connection_id == null || found.has(account.connection_id)) continue;
    const connection = connections.find((c) => c.id === account.connection_id);
    if (connection) found.set(connection.id, { connection, account });
  }
  return [...found.values()];
}

/** "Sync all" asks only the banks that can answer; the rest need the user first. */
export function splitSyncable(banks: readonly SyncBank[]): { syncable: SyncBank[]; skipped: SyncBank[] } {
  return { syncable: banks.filter((b) => b.canSync), skipped: banks.filter((b) => !b.canSync) };
}

/** The oldest sync among the banks, so the line never overstates freshness. */
export function lastSyncText(banks: readonly SyncBank[], formatStamp: (iso: string) => string): string {
  const stamps = banks.flatMap((b) => (b.lastSyncedAt ? [b.lastSyncedAt] : []));
  if (stamps.length === 0) return t('sync.never');
  if (stamps.length < banks.length) {
    return t('sync.someNever', { count: banks.length - stamps.length, total: banks.length });
  }
  const stamp = formatStamp(stamps.reduce((a, b) => (Date.parse(b) < Date.parse(a) ? b : a)));
  return banks.length === 1 ? t('sync.last', { stamp }) : t('sync.lastBanks', { stamp, banks: banks.length });
}

export interface SyncStatusLine {
  tone: SyncBank['tone'];
  text: string;
}

/** One bank: its status. Several: each one with a problem, or a single "all fine" line. */
export function syncStatusLines(banks: readonly SyncBank[]): SyncStatusLine[] {
  const shown = banks.length > 1 ? banks.filter((b) => b.tone !== 'ok') : banks;
  if (banks.length > 1 && shown.length === 0) return [{ tone: 'ok', text: banks[0]!.statusLabel }];
  return shown.map((b) => ({ tone: b.tone, text: t('sync.bankStatus', { bank: b.name, status: b.statusLabel }) }));
}

export interface BankSyncResult {
  bank: string;
  kind: 'report' | 'error';
  text: string;
}

/** What to say after the run: one line per bank, failures first, then the skipped ones. */
export function syncResultText(results: readonly BankSyncResult[], skipped: readonly SyncBank[]): string {
  if (results.length === 1 && skipped.length === 0) return results[0]!.text;
  const ordered = [...results.filter((r) => r.kind === 'error'), ...results.filter((r) => r.kind !== 'error')];
  return [
    ...ordered.map((r) => t('sync.bankResult', { bank: r.bank, message: r.text })),
    ...skipped.map((b) => t('sync.bankSkipped', { bank: b.name, status: b.statusLabel })),
  ].join('\n');
}
