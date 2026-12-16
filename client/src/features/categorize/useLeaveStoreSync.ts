/**
 * The Categorize strip's link to the leave prompt (`leave.store`): a page
 * opened again after "Stay" takes its strip back; the rows still WAITING are
 * published on every change and when the page goes away; the prompt's answers
 * for rows of this strip ("sent", "dropped") come back as reducer actions.
 * Nothing is sent from here.
 */

import { useEffect, useSyncExternalStore, type MutableRefObject } from 'react';

import { pendingSkips, unlocked, waitingSkips, type AcceptAction, type AcceptState, type UndoEntry } from './accept.logic';
import { leaveStore } from './leave.store';
import { useUnloadGuard } from './useUnloadGuard';

export function useLeaveStoreSync({
  budgetId,
  stack,
  stateRef,
  send,
  nextSeq,
}: {
  budgetId: string | null;
  stack: UndoEntry[];
  /** The accept state, updated in step with every dispatch. */
  stateRef: MutableRefObject<AcceptState>;
  send: (action: AcceptAction) => void;
  nextSeq: () => number;
}): void {
  // A page opened again after "Stay" takes its strip back.
  useEffect(() => {
    if (!budgetId) return;
    const restored = leaveStore.takeRestore(budgetId);
    if (restored.length === 0) return;
    send({
      type: 'skipsRestored',
      entries: restored.map((entry) => ({ ...unlocked(entry), seq: nextSeq() })),
    });
    // Once per budget: send and nextSeq are per-render closures over the accept hook's refs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [budgetId]);

  // The page publishes the rows still WAITING in its strip, every time it changes
  // (rows Done has taken are committed: they are sent even if the page goes away,
  // and are not offered to the leave prompt). The shell
  // watches the route and the active budget: when either leaves this page with rows
  // still in the strip, it asks what to do with them (a page torn down by the
  // navigator cannot be relied on to speak for itself). Nothing is sent from here.
  useUnloadGuard(pendingSkips({ stack }).length > 0);
  useEffect(() => {
    if (budgetId) leaveStore.publish(budgetId, waitingSkips({ stack }));
  }, [budgetId, stack]);
  useEffect(() => {
    return () => {
      // Gone (a budget switch): the prompt can no longer reach this page, only its
      // last strip, and only the rows still waiting: Done has committed the rest.
      if (budgetId) {
        // eslint-disable-next-line react-hooks/exhaustive-deps -- the accept state, not a node: the cleanup reads its LAST value on purpose.
        leaveStore.publish(budgetId, waitingSkips(stateRef.current));
        leaveStore.pageClosed(budgetId);
      }
    };
  }, [budgetId, stateRef]);

  // The prompt dealt with rows of this strip while the page was behind another route.
  const commands = useSyncExternalStore(leaveStore.subscribe, () => leaveStore.getState().commands);
  useEffect(() => {
    if (!budgetId || commands.length === 0) return;
    for (const command of leaveStore.takeCommands(budgetId)) {
      for (const id of command.ids) {
        const entry = stateRef.current.stack.find((e) => e.kind === 'skip' && e.item.transactionId === id);
        if (!entry) continue;
        if (command.kind === 'sent') {
          // Already sent by the prompt: leave the strip, rows stay hidden.
          send({ type: 'skipSending', seq: entry.seq });
          send({ type: 'skipDone', requestId: id });
        } else {
          send({ type: 'skipDropped', transactionId: id });
        }
      }
    }
    // Per batch of prompt commands: send and stateRef read the accept hook's latest state.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [budgetId, commands]);
}
