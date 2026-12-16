/**
 * The Categorize accept flow: optimistic filing, the undo toast and the
 * server's answer. Every request is built from the queue data the page shows
 * (explicit pairs for rows and for "accept all", one server-resolved bundle
 * for a card). A failure restores exactly the optimistically hidden rows and
 * refetches the queue; a bundle whose count moved (409) also drops the
 * optimistic card so the fresh count shows.
 *
 * Undo and Z pop a STACK of the visit's actions in key-press order. An accept
 * is undone through the API (waiting for its answer if it is still in flight).
 * A skip is permanent and budget-wide, so it is NEVER sent on a timer: it waits
 * in the "Leaving uncategorized" strip, where Undo (or Z) cancels it and its
 * row returns, until the person presses Done. Leaving the page or switching
 * budget with rows in the strip hands them to the leave prompt (Send and leave /
 * Keep them and leave / Stay); closing the tab sends nothing.
 */

import { useEffect, useReducer, useRef, useState } from 'react';

import {
  budgetApi,
  useAcceptCategorizeMutation,
  useSkipCategorizeMutation,
  useUndoCategorizeMutation,
  type CategorizeDecisionItem,
  type CategorizeQueueRow,
  type CategorizeSuggestion,
} from '@/budget/data/api';
import { apiErrorMessage } from '@/platform/api/baseQuery';
import { useAppDispatch } from '@/state/hooks';

import {
  acceptIdle,
  acceptReducer,
  filedCountLabel,
  filedLabel,
  filedManyLabel,
  initialAcceptState,
  skippedLabel,
  skipUndoIds,
  pendingSkips,
  topEntry,
  withoutPendingSkips,
  type SkipEntry,
  type AcceptAction,
  type AcceptState,
  type FiledItem,
  type TrackedRun,
  type TrackedUndo,
} from './accept.logic';
import { useLeaveStoreSync } from './useLeaveStoreSync';
import type { ShownBundle } from './queue.logic';
import { t } from './i18n';
import {
  bundleChangedMessage,
  bundleToastLabel,
  isBundleChanged,
  rowsGoneFromQueue,
  rowSubject,
  skipFailureKind,
  type PickedCategory,
} from './page.logic';
import {
  transferAcceptError,
  transferDecisions,
  transferHeading,
  transferSubject,
  type TransferItem,
} from './transfer.logic';
import { acceptInChunks, undoInChunks, undoOutcome } from './undo.logic';

/** How long the message toast stays; a skip in the strip does not depend on it. */
const UNDO_TOAST_MS = 10_000;
/** The queue contract's page cap; bundle rows page through it. */
const QUEUE_PAGE = 200;

export interface CategorizeAccept {
  state: AcceptState;
  idle: boolean;
  goneBundleKeys: ReadonlySet<string>;
  /** Bumped when a bundle accept was refused with 409; the view collapses that card. */
  bundleChangeTick: number;
  fileRow: (row: CategorizeQueueRow, suggestion: CategorizeSuggestion) => Promise<boolean>;
  pickCategory: (row: CategorizeQueueRow, category: PickedCategory) => Promise<boolean>;
  /** Move the row to the "Leaving uncategorized" strip; nothing is sent until Done. */
  skipRow: (row: CategorizeQueueRow) => boolean;
  /** File the selected rows with one picked category: one toast, one Undo for all of them. */
  fileRows: (rows: readonly CategorizeQueueRow[], category: PickedCategory) => Promise<boolean>;
  /** Move the selected rows to the strip as one batch: one toast, one Undo for all of them. */
  skipRows: (rows: readonly CategorizeQueueRow[]) => boolean;
  /** Take one row out of the strip (its row returns); false when it is not there any more. */
  cancelSkip: (transactionId: string) => boolean;
  /** Done: send every row in the strip, permanently, for the whole budget. */
  sendSkips: () => Promise<void>;
  acceptBundle: (bundle: ShownBundle, knownRows: readonly CategorizeQueueRow[]) => Promise<boolean>;
  /** File every row of one bundle with a picked category (the card's header picker). */
  pickBundleCategory: (bundle: ShownBundle, category: PickedCategory) => Promise<boolean>;
  acceptAll: (bundles: readonly ShownBundle[]) => Promise<boolean>;
  /**
   * Accept Jev's transfer answers: each row is linked to the account it names.
   * Same toast and Undo as a category accept; a transfer files no category, so
   * the toast names the transfer instead of a category.
   */
  acceptTransfers: (items: readonly TransferItem[]) => Promise<boolean>;
  /**
   * Move a Jev transfer answer to the same "Leaving uncategorized" strip a
   * category row uses: nothing is sent until Done, Undo cancels it. The row is
   * left without a category and without a transfer answer, for good.
   */
  skipTransfer: (item: TransferItem) => boolean;
  /** Several Jev answers to the strip as one batch: one toast, one Undo. */
  skipTransfers: (items: readonly TransferItem[]) => boolean;
  /** A Transfers bulk action of its own requests, as ONE stack entry with its own Undo. */
  track: (hideIds: readonly string[], run: () => Promise<TrackedRun>) => Promise<boolean>;
  /**
   * Hide Jev's transfer answers while their refusal is on its way: the lists do
   * not show a row already answered, and a second press cannot send it twice.
   * They are not queue rows, so no queue count moves; `restore` puts them back.
   */
  refuseInFlight: (ids: readonly string[]) => { done: () => void; restore: () => void };
  /** Say something with no stack entry behind it: no Undo. */
  notice: (label: string) => void;
  /** Undo the most recent action; resolves to the transactions that came back to the queue. */
  undoLast: () => Promise<string[]>;
  dismissError: () => void;
}

export function useCategorizeAccept({
  budgetId,
  formatMoney,
  queueRefetch,
  queueUpdatedAt,
  queueRowIds,
  queueSize,
}: {
  budgetId: string | null;
  formatMoney: (cents: number) => string;
  queueRefetch: () => void;
  /** The queue read's fulfilled timestamp: clears optimistic bundle removals. */
  queueUpdatedAt: number;
  /** The rows the queue read lists now: hidden ids outside it are forgotten. */
  queueRowIds: readonly string[];
  /** Rows the whole queue holds (the loaded page may be shorter). */
  queueSize: number;
}): CategorizeAccept {
  const [accept] = useAcceptCategorizeMutation();
  const [undo] = useUndoCategorizeMutation();
  const [skip] = useSkipCategorizeMutation();
  const storeDispatch = useAppDispatch();
  const [state, reduce] = useReducer(acceptReducer, initialAcceptState);
  /** The latest state, updated in step with every dispatch so async code reads it fresh. */
  const stateRef = useRef(state);
  const send = (action: AcceptAction) => {
    stateRef.current = acceptReducer(stateRef.current, action);
    reduce(action);
  };
  const [goneBundleKeys, setGoneBundleKeys] = useState<ReadonlySet<string>>(new Set());
  const [bundleChangeTick, setBundleChangeTick] = useState(0);
  const inFlight = useRef(false);
  const seqRef = useRef(0);
  /** Each accept's request, so Undo can wait for the answer of the action it is about to reverse. */
  const requests = useRef(new Map<number, Promise<boolean>>());
  /** The transactions the server accepted for a request. */
  const resultIds = useRef(new Map<number, string[]>());
  const sendingSkips = useRef(false);
  /** The Undo of each tracked bulk action (Transfers), by stack seq. */
  const trackedUndo = useRef(new Map<number, () => Promise<TrackedUndo>>());
  /** False once the page is gone: a late answer must not touch the (unmounted) queue hook. */
  const mounted = useRef(true);
  const refetch = () => {
    if (mounted.current) queueRefetch();
  };

  /** One accept request of at most the contract's cap (`acceptInChunks` slices). */
  const acceptChunk = (items: CategorizeDecisionItem[]) => accept({ budgetId: budgetId ?? '', items }).unwrap();

  const nextSeq = () => {
    seqRef.current += 1;
    return seqRef.current;
  };

  const rowIdsRef = useRef(queueRowIds);
  rowIdsRef.current = queueRowIds;
  const queueSizeRef = useRef(queueSize);
  queueSizeRef.current = queueSize;
  useEffect(() => {
    setGoneBundleKeys(new Set());
    // A pending skip whose row has left the queue (categorized elsewhere, taken
    // by a bulk accept) is dropped, never sent: there is nothing left to skip.
    const strip = pendingSkips(stateRef.current).filter((entry) => !entry.sending && !entry.fromTransfer);
    const gone = rowsGoneFromQueue(
      strip.map((entry) => entry.item.transactionId),
      new Set(rowIdsRef.current),
      queueSizeRef.current,
      rowIdsRef.current.length,
    );
    for (const id of gone) send({ type: 'skipDropped', transactionId: id });
    send({ type: 'prune', presentIds: rowIdsRef.current });
  }, [queueUpdatedAt]);

  useEffect(() => {
    if (!state.toast) return;
    const id = setTimeout(() => send({ type: 'dismissToast' }), UNDO_TOAST_MS);
    return () => clearTimeout(id);
  }, [state.toast]);

  // The strip's link to the leave prompt: restore after "Stay", publish, page close, prompt commands.
  useLeaveStoreSync({ budgetId, stack: state.stack, stateRef, send, nextSeq });
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const markGone = (key: string, gone: boolean) =>
    setGoneBundleKeys((prev) => {
      const next = new Set(prev);
      if (gone) next.add(key);
      else next.delete(key);
      return next;
    });

  const filedItem = (row: CategorizeQueueRow, categoryId: string, categoryName: string): FiledItem => ({
    transactionId: row.transaction_id,
    categoryId,
    categoryName,
    subject: rowSubject(row, formatMoney),
  });

  /**
   * File explicit pairs. A single row (keyboard filing) may overlap another
   * request so quick presses are never dropped; a batch is exclusive.
   */
  const runItems = (
    items: CategorizeDecisionItem[],
    filed: FiledItem[],
    label: string,
    { exclusive = false, transfer = false }: { exclusive?: boolean; transfer?: boolean } = {},
  ): Promise<boolean> => {
    if (!budgetId || items.length === 0) return Promise.resolve(false);
    if (exclusive && inFlight.current) return Promise.resolve(false);
    if (exclusive) inFlight.current = true;
    const requestIds = filed.map((item) => item.transactionId);
    const seq = nextSeq();
    send({
      type: 'acceptStarted',
      items: filed,
      entry: { seq, kind: 'accept', label, transactionIds: requestIds, confirmed: false, fromTransfer: transfer },
    });
    const request = (async () => {
      // Past the contract's per-request cap the rows go in chunks; a chunk that
      // fails after others went through keeps what was filed (undoable) and
      // brings the rest back with the error.
      const done: CategorizeDecisionItem[] = [];
      const ids = () => done.map((item) => item.transaction_id);
      try {
        await acceptInChunks(items, acceptChunk, done);
        resultIds.current.set(seq, ids());
        send({ type: 'acceptSucceeded', seq, transactionIds: ids(), requestIds, label });
        return true;
      } catch (err) {
        const sentence = transfer ? transferAcceptError(err) : undefined;
        const error = sentence ?? apiErrorMessage(err, t('error.accept'));
        if (done.length > 0) {
          resultIds.current.set(seq, ids());
          const partial = transfer ? t('transfer.linkedCount', { count: done.length }) : filedCountLabel(done.length);
          send({ type: 'acceptSucceeded', seq, transactionIds: ids(), requestIds, label: partial, error });
        } else {
          send({ type: 'acceptFailed', seq, requestIds, error });
        }
        refetch();
        return false;
      } finally {
        if (exclusive) inFlight.current = false;
      }
    })();
    requests.current.set(seq, request);
    return request;
  };

  const fileRow = (row: CategorizeQueueRow, suggestion: CategorizeSuggestion): Promise<boolean> => {
    const filed = filedItem(row, suggestion.category_id, suggestion.category_name);
    return runItems(
      [{ transaction_id: row.transaction_id, category_id: suggestion.category_id }],
      [filed],
      filedLabel(filed),
    );
  };

  const pickCategory = (row: CategorizeQueueRow, category: PickedCategory): Promise<boolean> => {
    const filed = filedItem(row, category.id, category.label);
    return runItems(
      [{ transaction_id: row.transaction_id, category_id: category.id }],
      [filed],
      filedLabel(filed),
    );
  };

  /**
   * File every given row with one picked category (the selection bar's
   * "Categorize as…"): one request path, one toast, ONE Undo for the batch.
   */
  const fileRows = (rows: readonly CategorizeQueueRow[], category: PickedCategory): Promise<boolean> => {
    const filed = rows.map((row) => filedItem(row, category.id, category.label));
    return runItems(
      rows.map((row) => ({ transaction_id: row.transaction_id, category_id: category.id })),
      filed,
      filedManyLabel(filed),
      { exclusive: true },
    );
  };

  /**
   * Send these strip rows, one request each. They are LOCKED first (no Undo, Z
   * passes over them), and each is re-checked right before its request: a row
   * that has since left the strip is never sent. A row the server refuses for good
   * (categorized elsewhere, 400/403/404) leaves the strip with a note; a network or
   * 5xx failure keeps it in the strip for another try. The loop finishes even if
   * the page goes away: Done has committed these rows.
   */
  const sendRows = async (rows: readonly SkipEntry[]): Promise<{ sent: string[]; failed: number }> => {
    if (!budgetId) return { sent: [], failed: 0 };
    send({ type: 'skipsLocked', seqs: rows.map((entry) => entry.seq) });
    const sent: string[] = [];
    let failed = 0;
    for (const row of rows) {
      const entry = stateRef.current.stack.find((e) => e.seq === row.seq);
      if (!entry || entry.kind !== 'skip') continue;
      const { item } = entry;
      send({ type: 'skipSending', seq: entry.seq });
      try {
        await skip({ budgetId, transactionId: item.transactionId }).unwrap();
        send({ type: 'skipDone', requestId: item.transactionId });
        sent.push(item.transactionId);
      } catch (err) {
        failed += 1;
        const kind = skipFailureKind(err);
        if (kind !== 'retry') {
          // Refused for good: it leaves the strip with a note, it is not retried forever.
          const note = kind === 'refused' ? t('error.skipRefused', { subject: item.subject }) : t('error.skipRejected', { subject: item.subject });
          send({ type: 'skipFailed', requestId: item.transactionId, error: note });
        } else {
          send({ type: 'skipRetained', entry, error: apiErrorMessage(err, t('error.skip')) });
        }
      }
    }
    if (failed > 0) refetch();
    return { sent, failed };
  };

  /** Done: every row in the strip is sent now. */
  const sendSkips = async (): Promise<void> => {
    if (!budgetId || sendingSkips.current) return;
    sendingSkips.current = true;
    try {
      await sendRows(pendingSkips(stateRef.current).filter((entry) => !entry.sending));
    } finally {
      sendingSkips.current = false;
    }
  };

  const skipEntry = (row: CategorizeQueueRow, label: (item: FiledItem) => string, batch?: number): SkipEntry => {
    const item = filedItem(row, '', '');
    const meta = {
      payeeId: row.payee_id,
      topCategoryId: row.suggestions[0]?.category_id ?? null,
      amount: row.amount,
    };
    return { seq: nextSeq(), kind: 'skip', label: label(item), item, meta, batch };
  };

  const skipRow = (row: CategorizeQueueRow): boolean => {
    if (!budgetId) return false;
    send({ type: 'skipStarted', entry: skipEntry(row, skippedLabel) });
    return true;
  };

  /**
   * The selection bar's "Leave uncategorized": every row goes to the strip at
   * once, as one batch, so one toast speaks of them all and one Undo takes them
   * all back. Nothing is sent until Done, as for a single row.
   */
  const skipRows = (rows: readonly CategorizeQueueRow[]): boolean => {
    if (!budgetId || rows.length === 0) return false;
    if (rows.length === 1) return skipRow(rows[0]!);
    const batch = seqRef.current + 1;
    send({ type: 'skipsStarted', entries: rows.map((row) => skipEntry(row, skippedLabel, batch)) });
    return true;
  };
  /**
   * Move a Jev transfer answer to the same "Leaving uncategorized" strip a
   * category row uses: nothing is sent until Done, and the row can be taken
   * back there. A skip is a standing decision, so it is never offered again.
   */
  const transferSkipEntry = (item: TransferItem, batch?: number): SkipEntry => {
    const entryItem: FiledItem = { transactionId: item.transaction_id, categoryId: '', categoryName: '', subject: transferSubject(item, formatMoney) };
    const meta = { payeeId: item.payee_id, topCategoryId: null, amount: item.amount };
    return { seq: nextSeq(), kind: 'skip', label: skippedLabel(entryItem), item: entryItem, meta, fromTransfer: true, batch };
  };
  const skipTransfer = (item: TransferItem): boolean => {
    if (!budgetId) return false;
    send({ type: 'skipStarted', entry: transferSkipEntry(item) });
    return true;
  };
  /** Several Jev answers to the strip as one batch: one toast, one Undo (as `skipRows`). */
  const skipTransfers = (items: readonly TransferItem[]): boolean => {
    if (!budgetId || items.length === 0) return false;
    if (items.length === 1) return skipTransfer(items[0]!);
    const batch = seqRef.current + 1;
    send({ type: 'skipsStarted', entries: items.map((item) => transferSkipEntry(item, batch)) });
    return true;
  };

  /**
   * A Transfers bulk action made of its own requests (Jev's accept, the
   * matcher's link or dismiss): ONE stack entry and one toast for all of it,
   * exclusive like a batch. `hideIds` leave the transfer lists at once; `run`
   * says which stayed answered, the toast line and how Undo reverses it.
   */
  const track = (hideIds: readonly string[], run: () => Promise<TrackedRun>): Promise<boolean> => {
    if (!budgetId || inFlight.current || hideIds.length === 0) return Promise.resolve(false);
    inFlight.current = true;
    const requestIds = [...hideIds];
    const seq = nextSeq();
    const items = requestIds.map((id) => ({ transactionId: id, categoryId: '', categoryName: '', subject: '' }));
    const entry = { seq, kind: 'accept' as const, label: '', transactionIds: [], confirmed: false, fromTransfer: true };
    send({ type: 'acceptStarted', items, entry });
    const request = (async () => {
      try {
        const out = await run();
        if (out.answered.length === 0) throw new Error(out.error ?? t('error.accept'));
        trackedUndo.current.set(seq, out.undo);
        resultIds.current.set(seq, out.answered);
        send({ type: 'acceptSucceeded', seq, transactionIds: out.answered, requestIds, label: out.label, error: out.error });
        return true;
      } catch (err) {
        send({ type: 'acceptFailed', seq, requestIds, error: err instanceof Error ? err.message : apiErrorMessage(err, t('error.accept')) });
        return false;
      } finally {
        inFlight.current = false;
      }
    })();
    requests.current.set(seq, request);
    return request;
  };

  /**
   * Hide Jev's transfer answers while their refusal is on its way, so the lists
   * do not show a row the person already answered and a second press cannot send
   * it twice. They never count against the queue: it does not list them. The
   * caller restores them when the request fails.
   */
  const refuseInFlight = (ids: readonly string[]): { done: () => void; restore: () => void } => {
    const copy = [...ids];
    send({ type: 'refuseStarted', ids: copy });
    return {
      done: () => send({ type: 'refuseFinished', ids: copy }),
      restore: () => send({ type: 'refuseFailed', ids: copy }),
    };
  };

  const cancelSkip = (transactionId: string): boolean => {
    const entry = stateRef.current.stack.find((e) => e.kind === 'skip' && e.item.transactionId === transactionId);
    if (!entry || (entry.kind === 'skip' && entry.sending)) return false;
    send({ type: 'skipCancelled', transactionId });
    return true;
  };

  /**
   * Accept one bundle. The server resolves the rows from the bundle key and
   * knows nothing of a skip that is still pending, so while any skip is pending
   * the rows are fetched and sent explicitly, minus the rows being left out
   * (the count check stands in for the server's `expected_count` guard).
   */
  const acceptBundleRows = async (bundle: ShownBundle): Promise<CategorizeDecisionItem[]> => {
    if (!budgetId) return [];
    if (pendingSkips(stateRef.current).length === 0) {
      const result = await accept({ budgetId, bundleKey: bundle.bundle_key, expectedCount: bundle.serverCount }).unwrap();
      return result.items;
    }
    const rows = await bundleItems(bundle, bundle.suggestion.category_id);
    if (rows.length !== bundle.serverCount) {
      throw {
        status: 409,
        code: 'categorize_bundle_changed',
        params: { expected: bundle.serverCount, actual: rows.length },
      };
    }
    return acceptInChunks(withoutPendingSkips(rows, stateRef.current), acceptChunk);
  };

  const acceptBundle = (bundle: ShownBundle, knownRows: readonly CategorizeQueueRow[]): Promise<boolean> => {
    if (!budgetId || inFlight.current) return Promise.resolve(false);
    inFlight.current = true;
    markGone(bundle.bundle_key, true);
    const leaving = new Set(pendingSkips(stateRef.current).map((entry) => entry.item.transactionId));
    const filed = knownRows
      .filter((row) => !leaving.has(row.transaction_id))
      .map((row) => filedItem(row, bundle.suggestion.category_id, bundle.suggestion.category_name));
    const requestIds = filed.map((item) => item.transactionId);
    const seq = nextSeq();
    send({
      type: 'acceptStarted',
      items: filed,
      entry: { seq, kind: 'accept', label: bundleToastLabel(bundle), transactionIds: [], confirmed: false },
    });
    const request = (async () => {
      try {
        const accepted = await acceptBundleRows(bundle);
        const ids = accepted.map((item) => item.transaction_id);
        if (ids.length === 0) {
          // Every row of the bundle was already in the strip or gone: nothing to undo, nothing to say.
          send({ type: 'acceptEmpty', seq, requestIds });
          markGone(bundle.bundle_key, false);
          refetch();
          return false;
        }
        resultIds.current.set(seq, ids);
        send({
          type: 'acceptSucceeded',
          seq,
          transactionIds: ids,
          requestIds,
          label: bundleToastLabel({ ...bundle, count: ids.length }),
        });
        return true;
      } catch (err) {
        const changed = isBundleChanged(err);
        send({
          type: 'acceptFailed',
          seq,
          requestIds,
          error: changed ? bundleChangedMessage(err) : apiErrorMessage(err, t('error.accept')),
        });
        markGone(bundle.bundle_key, false);
        if (changed) setBundleChangeTick((tick) => tick + 1);
        refetch();
        return false;
      } finally {
        inFlight.current = false;
      }
    })();
    requests.current.set(seq, request);
    return request;
  };

  /**
   * File a whole bundle with a picked category (the card's header picker). The
   * server only resolves a bundle to its own suggestion, so the rows are read
   * from the queue and sent as explicit pairs; a row already waiting in the
   * strip keeps its own answer. The card leaves optimistically and comes back
   * if the request fails.
   */
  const pickBundleCategory = (bundle: ShownBundle, category: PickedCategory): Promise<boolean> => {
    if (!budgetId || inFlight.current) return Promise.resolve(false);
    inFlight.current = true;
    markGone(bundle.bundle_key, true);
    const seq = nextSeq();
    const label = bundleToastLabel({ ...bundle, suggestion: { ...bundle.suggestion, category_name: category.label } });
    send({
      type: 'acceptStarted',
      items: [],
      entry: { seq, kind: 'accept', label: '', transactionIds: [], confirmed: false },
    });
    const request = (async () => {
      try {
        const items = withoutPendingSkips(await bundleItems(bundle, category.id), stateRef.current);
        const accepted = await acceptInChunks(items, acceptChunk);
        const ids = accepted.map((item) => item.transaction_id);
        if (ids.length === 0) {
          send({ type: 'acceptEmpty', seq, requestIds: [] });
          markGone(bundle.bundle_key, false);
          refetch();
          return false;
        }
        resultIds.current.set(seq, ids);
        send({ type: 'acceptSucceeded', seq, transactionIds: ids, requestIds: [], label });
        return true;
      } catch (err) {
        send({ type: 'acceptFailed', seq, requestIds: [], error: apiErrorMessage(err, t('error.accept')) });
        markGone(bundle.bundle_key, false);
        refetch();
        return false;
      } finally {
        inFlight.current = false;
      }
    })();
    requests.current.set(seq, request);
    return request;
  };

  /** Every row of one bundle, paged at the contract's 200-row cap, filed with `categoryId`. */
  const bundleItems = async (bundle: ShownBundle, categoryId: string): Promise<CategorizeDecisionItem[]> => {
    if (!budgetId) return [];
    const items: CategorizeDecisionItem[] = [];
    for (let offset = 0; offset < bundle.serverCount; offset += QUEUE_PAGE) {
      const page = await storeDispatch(
        budgetApi.endpoints.getCategorizeQueue.initiate(
          { budgetId, bundle: bundle.bundle_key, limit: QUEUE_PAGE, offset },
          { subscribe: false, forceRefetch: true },
        ),
      ).unwrap();
      for (const row of page.rows) {
        items.push({ transaction_id: row.transaction_id, category_id: categoryId });
      }
      if (page.rows.length < QUEUE_PAGE) break;
    }
    return items;
  };

  const acceptAll = (bundles: readonly ShownBundle[]): Promise<boolean> => {
    if (!budgetId || inFlight.current || bundles.length === 0) return Promise.resolve(false);
    inFlight.current = true;
    setGoneBundleKeys(new Set(bundles.map((bundle) => bundle.bundle_key)));
    const seq = nextSeq();
    send({
      type: 'acceptStarted',
      items: [],
      entry: { seq, kind: 'accept', label: '', transactionIds: [], confirmed: false },
    });
    const accepted: CategorizeDecisionItem[] = [];
    const finish = (error?: string) => {
      const ids = accepted.map((item) => item.transaction_id);
      if (ids.length > 0) {
        resultIds.current.set(seq, ids);
        send({
          type: 'acceptSucceeded',
          seq,
          transactionIds: ids,
          requestIds: [],
          label: filedCountLabel(ids.length),
          error,
        });
      } else {
        send({ type: 'acceptFailed', seq, requestIds: [], error: error ?? t('error.accept') });
      }
    };
    const request = (async () => {
      try {
        const all: CategorizeDecisionItem[] = [];
        for (const bundle of bundles) all.push(...(await bundleItems(bundle, bundle.suggestion.category_id)));
        // Rows the person is leaving out (a skip pending) are not part of "accept all".
        const items = withoutPendingSkips(all, stateRef.current);
        if (items.length === 0) {
          finish(t('error.accept'));
          setGoneBundleKeys(new Set());
          refetch();
          return false;
        }
        await acceptInChunks(items, acceptChunk, accepted);
        finish();
        return true;
      } catch (err) {
        finish(apiErrorMessage(err, t('error.accept')));
        setGoneBundleKeys(new Set());
        refetch();
        return false;
      } finally {
        inFlight.current = false;
      }
    })();
    requests.current.set(seq, request);
    return request;
  };

  /**
   * File Jev's transfer answers. The link is the server's own (the row's payee
   * becomes the account's transfer payee and the other side is paired), so this
   * is the same request path as a category accept — only the target differs —
   * and the same toast/Undo covers it.
   */
  const acceptTransfers = (items: readonly TransferItem[]): Promise<boolean> => {
    if (items.length === 0) return Promise.resolve(false);
    const filed: FiledItem[] = items.map((item) => ({
      transactionId: item.transaction_id,
      categoryId: item.transferAccountId,
      categoryName: transferHeading(item),
      subject: transferSubject(item, formatMoney),
    }));
    // One answer at a time: a second press while the first is in flight is dropped,
    // and the toast says how many rows went, never just the first one.
    const label =
      filed.length === 1
        ? t('toast.filed', { subject: filed[0]!.subject, category: filed[0]!.categoryName })
        : t('transfer.linkedCount', { count: filed.length });
    return runItems(transferDecisions(items), filed, label, { exclusive: true, transfer: true });
  };

  const undoLast = async (): Promise<string[]> => {
    if (!budgetId) return [];
    // Claim the top entry NOW, in press order: a press made while this waits
    // takes the next one down, never the one the person saw undone.
    const entry = topEntry(stateRef.current);
    if (!entry) return [];
    if (entry.kind === 'skip' && entry.sending) {
      // Rows are on their way to the server: they cannot be undone, and Z does not reach past them.
      send({ type: 'notice', label: t('toast.sending') });
      return [];
    }

    if (entry.kind === 'skip') {
      // A bulk batch comes back whole: every row of it still waiting in the strip.
      return skipUndoIds(stateRef.current, entry).filter((id) => cancelSkip(id));
    }

    send({ type: 'undoClaimed', seq: entry.seq });
    // Pressed while its request is in flight: wait for the answer, never drop the press.
    const answered = await (requests.current.get(entry.seq) ?? Promise.resolve(true));
    const ids = resultIds.current.get(entry.seq) ?? (answered ? entry.transactionIds : []);
    requests.current.delete(entry.seq);
    resultIds.current.delete(entry.seq);
    if (!answered || ids.length === 0) return [];

    send({ type: 'undoStarted' });
    const tracked = trackedUndo.current.get(entry.seq);
    if (tracked) {
      // A tracked bulk action reverses itself through its own requests.
      trackedUndo.current.delete(entry.seq);
      const report = await tracked();
      send({ type: 'undoFinished', restoredIds: report.restored, remaining: null, message: report.message, tone: report.tone });
      return report.restored;
    }
    const summary = await undoInChunks(ids, (chunk) => undo({ budgetId, transactionIds: chunk }).unwrap());
    const outcome = undoOutcome(summary);
    // What was not reached stays undoable, on top; what the server left alone cannot be undone.
    const remaining =
      summary.remaining.length > 0
        ? { seq: entry.seq, kind: 'accept' as const, label: entry.label, transactionIds: summary.remaining, confirmed: true }
        : null;
    const back = [...summary.restored, ...summary.alreadyRestored];
    send({ type: 'undoFinished', restoredIds: back, remaining, message: outcome.text, tone: outcome.tone });
    if (summary.failed) refetch();
    return back;
  };

  return {
    state,
    idle: acceptIdle(state),
    goneBundleKeys,
    bundleChangeTick,
    fileRow,
    pickCategory,
    skipRow,
    skipTransfer,
    skipTransfers,
    track,
    refuseInFlight,
    cancelSkip,
    sendSkips,
    fileRows,
    skipRows,
    acceptBundle,
    pickBundleCategory,
    acceptAll,
    acceptTransfers,
    notice: (label: string) => send({ type: 'notice', label }),
    undoLast,
    dismissError: () => send({ type: 'clearError' }),
  };
}
