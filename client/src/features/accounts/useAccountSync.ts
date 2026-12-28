/**
 * useAccountSync: the server-side view of the Accounts screen: the raw account
 * rows (the edit-account modal works on them) and the Sync button's state and
 * action, for the selected account's bank or, in All Accounts, every linked bank.
 */

import { useEffect, useRef, useState } from 'react';
import { type Href, useRouter } from 'expo-router';

import type { AccountRow } from '@/budget/data/rows';
import { useGetAccountsQuery, useGetConnectionsQuery, useGetSyncStatusQuery } from '@/budget/data/api';
import { bankDisplayName, canRequestSync, connectionStatusView, formatSyncStamp, requiresReauth, useSyncRunner } from '@/features/banks';
import { apiErrorMessage } from '@/platform/api/baseQuery';
import {
  type BankSyncResult,
  connectionsInView,
  lastSyncText,
  splitSyncable,
  type SyncBank,
  type SyncStatusLine,
  syncResultText,
  syncStatusLines,
} from './accountSync.logic';
import { t } from './i18n';

/** Poll cadence while a run this screen did not start is in progress; no polling otherwise. */
const ACTIVE_POLL_MS = 3_000;

export interface AccountSync {
  /** `reconnect`: the bank needs a new sign-in, so the button leads there instead. */
  kind: 'sync' | 'reconnect';
  label: string;
  syncing: boolean;
  disabled: boolean;
  lastSync: string;
  statuses: SyncStatusLine[];
  onPress: () => void;
}

export function useAccountSync(
  budgetId: string | null | undefined,
  selectedAccountId: string | null,
  onResult: (message: string) => void,
): { accountRows: AccountRow[] | undefined; sync: AccountSync | null } {
  const router = useRouter();
  const runner = useSyncRunner(budgetId);
  // Raw account rows (milli balances): the edit-account modal works on server
  // rows, and the domain model drops the bank-link columns.
  const accountRows = useGetAccountsQuery(budgetId ? { budgetId } : { budgetId: '' }, { skip: !budgetId });
  const connections = useGetConnectionsQuery(undefined, { skip: !budgetId });
  const banks = connectionsInView(accountRows.data ?? [], connections.data ?? [], selectedAccountId).map(
    ({ connection, account }): SyncBank => {
      const { tone, label } = connectionStatusView(connection.status);
      return {
        id: connection.id,
        externalId: connection.external_id,
        name: bankDisplayName(connection.institution ?? account.institution, connection.provider),
        tone,
        statusLabel: label,
        canSync: canRequestSync(connection.status),
        needsReauth: requiresReauth(connection.status),
        lastSyncedAt: connection.last_synced_at,
      };
    },
  );

  // Runs started here, by connection id: switching accounts keeps each bank's own state.
  const [running, setRunning] = useState<readonly string[]>([]);

  // Runs started elsewhere (the background poller, another screen).
  const [pollMs, setPollMs] = useState(0);
  const status = useGetSyncStatusQuery(undefined, { skip: banks.length === 0, pollingInterval: pollMs });
  const activeElsewhere = banks.some((b) => {
    if (running.includes(b.id)) return false;
    const state = status.data?.connections.find((c) => c.id === b.id)?.state;
    return state === 'syncing' || state === 'queued';
  });
  useEffect(() => setPollMs(activeElsewhere ? ACTIVE_POLL_MS : 0), [activeElsewhere]);

  // When such a run ends, load what it brought in.
  const { refresh } = runner;
  const wasActive = useRef(false);
  useEffect(() => {
    if (wasActive.current && !activeElsewhere) refresh();
    wasActive.current = activeElsewhere;
  }, [activeElsewhere, refresh]);

  const syncOne = async (bank: SyncBank): Promise<BankSyncResult> => {
    try {
      const outcome = await runner.run(bank.id, 'sync');
      return { bank: bank.name, ...outcome };
    } catch (err) {
      return { bank: bank.name, kind: 'error', text: apiErrorMessage(err, t('sync.failed')) };
    }
  };

  const syncBanks = async (targets: readonly SyncBank[], skipped: readonly SyncBank[]) => {
    const ids = targets.map((b) => b.id);
    setRunning((r) => [...r, ...ids]);
    const results = await Promise.all(targets.map(syncOne));
    setRunning((r) => r.filter((id) => !ids.includes(id)));
    // A failed run can change the bank's status (e.g. it now needs a new sign-in).
    if (results.some((r) => r.kind === 'error')) void connections.refetch();
    onResult(syncResultText(results, skipped));
  };

  let sync: AccountSync | null = null;
  const first = banks[0];
  if (first) {
    const all = selectedAccountId == null;
    const { syncable, skipped } = splitSyncable(banks);
    const syncing = activeElsewhere || banks.some((b) => running.includes(b.id));
    const reconnect = !all && first.needsReauth;
    // One account: ask even for a paused bank, the server says why it cannot.
    const targets = all ? syncable : banks;
    const idleLabel = reconnect ? t('sync.reconnect') : all ? t('sync.all') : t('sync.one');
    sync = {
      kind: reconnect ? 'reconnect' : 'sync',
      label: syncing ? t('sync.syncing') : idleLabel,
      syncing,
      disabled: syncing || targets.length === 0,
      lastSync: lastSyncText(banks, formatSyncStamp),
      statuses: syncStatusLines(banks),
      onPress: () => {
        if (reconnect) {
          router.push(`/connect-bank?itemId=${first.externalId}&connectionId=${first.id}` as Href);
        } else {
          void syncBanks(targets, all ? skipped : []);
        }
      },
    };
  }

  return { accountRows: accountRows.data, sync };
}
