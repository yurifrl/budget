/**
 * The Transfers tab's bulk actions (the selection bar), each ONE step with one
 * toast on the page's accept flow, for a selection of either kind or both:
 *
 * - Accept: Jev's answers go through the categorize accept (chunked), the
 *   matcher's sure pairs through one link request. Undo reverses both: the
 *   categorize undo for Jev's rows, an unlink for the matcher's.
 * - Not a transfer: the matcher's pairs are dismissed in one request (Undo
 *   clears the mark); Jev's answers are refused one request each, and a
 *   refusal has no way back on the server, so the bar asked first. With
 *   matcher rows in it, the step's Undo brings those back and says how many of
 *   Jev's stay refused; with only Jev's rows there is nothing to undo, so the
 *   step is a plain notice, as for one row.
 * - Leave uncategorized: Jev's answers to the strip as one batch.
 *
 * The parts run one after the other (never racing each other); the accept
 * flow is busy the whole time, so the bar stays disabled until it is done. A
 * part that fails gives its rows back and the toast says how many went through.
 */

import {
  useAcceptCategorizeMutation,
  useLinkTransfersMutation,
  useMarkTransfersMutation,
  useRefuseCategorizeTransferMutation,
  useUndoCategorizeMutation,
  useUnlinkTransfersMutation,
  type CategorizeDecisionItem,
} from '@/budget/data/api';
import { apiErrorMessage } from '@/platform/api/baseQuery';

import type { TrackedUndo } from './accept.logic';
import { t } from './i18n';
import { transferAcceptError, transferDecisions, type TransferItem } from './transfer.logic';
import { transferHideIds, type TransferBulkPlan } from './transferSelection.logic';
import { acceptInChunks, undoInChunks, undoOutcome } from './undo.logic';
import type { CategorizeAccept } from './useCategorizeAccept';

type Accept = Pick<CategorizeAccept, 'track' | 'refuseInFlight' | 'notice' | 'skipTransfers'>;

export function useTransferBulk({ budgetId, accept }: { budgetId: string | null; accept: Accept }) {
  const [acceptRows] = useAcceptCategorizeMutation();
  const [undoRows] = useUndoCategorizeMutation();
  const [link] = useLinkTransfersMutation();
  const [unlink] = useUnlinkTransfersMutation();
  const [mark] = useMarkTransfersMutation();
  const [refuse] = useRefuseCategorizeTransferMutation();
  const scope = { budgetId: budgetId ?? '' };

  /** Undo a step: Jev's accepted rows through the categorize undo, the matcher part through its own request. */
  const undoParts = async (
    jevIds: readonly string[],
    matcher: { ids: readonly string[]; revert: () => Promise<unknown> } | null,
    kept: number,
  ): Promise<TrackedUndo> => {
    const restored: string[] = [];
    const problems: string[] = [];
    if (jevIds.length > 0) {
      const summary = await undoInChunks(jevIds, (chunk) => undoRows({ ...scope, transactionIds: chunk }).unwrap());
      restored.push(...summary.restored, ...summary.alreadyRestored);
      const outcome = undoOutcome(summary);
      if (outcome.tone === 'problem') problems.push(outcome.text);
    }
    if (matcher && matcher.ids.length > 0) {
      try {
        await matcher.revert();
        restored.push(...matcher.ids);
      } catch (err) {
        problems.push(apiErrorMessage(err, t('transfer.undoMatcherFailed')));
      }
    }
    const lines = problems.length > 0 ? problems : [t('undo.done', { count: restored.length })];
    if (kept > 0) lines.push(t('transfer.refuseKept', { count: kept }));
    return { restored, message: lines.join(' '), tone: problems.length > 0 ? 'problem' : 'ok' };
  };

  /** Accept: Jev's answers linked to the accounts they name, the matcher's sure pairs linked. */
  const acceptAll = (plan: TransferBulkPlan['accept']): Promise<boolean> =>
    accept.track(transferHideIds(plan.jev, plan.matcherIds), async () => {
      const errors: string[] = [];
      const jevDone: CategorizeDecisionItem[] = [];
      let linked: string[] = [];
      if (plan.jev.length > 0) {
        try {
          await acceptInChunks(transferDecisions(plan.jev), (items) => acceptRows({ ...scope, items }).unwrap(), jevDone);
        } catch (err) {
          errors.push(transferAcceptError(err) ?? apiErrorMessage(err, t('error.accept')));
        }
      }
      if (plan.links.length > 0) {
        try {
          linked = (await link({ ...scope, links: plan.links }).unwrap()).linked;
        } catch (err) {
          errors.push(apiErrorMessage(err, t('transfer.linkFailed')));
        }
      }
      const jevIds = jevDone.map((item) => item.transaction_id);
      const matcherIds = linked.length > 0 ? plan.matcherIds : [];
      return {
        answered: [...jevIds, ...matcherIds],
        label: t('transfer.linkedCount', { count: jevIds.length + matcherIds.length }),
        error: errors.length > 0 ? errors.join(' ') : undefined,
        undo: () =>
          undoParts(jevIds, { ids: matcherIds, revert: () => unlink({ ...scope, transactionIds: linked }).unwrap() }, 0),
      };
    });

  /** Jev's refusals, one request each, in order: the ones that landed and the ones that did not. */
  const refuseEach = async (items: readonly TransferItem[]): Promise<{ done: string[]; error?: string }> => {
    const done: string[] = [];
    let error: string | undefined;
    for (const item of items) {
      try {
        await refuse({ ...scope, transactionId: item.transaction_id, transferAccountId: item.transferAccountId }).unwrap();
        done.push(item.transaction_id);
      } catch (err) {
        error ??= apiErrorMessage(err, t('transfer.refuseFailed'));
      }
    }
    return { done, error };
  };

  /** A refusal line that never claims more than went through. */
  const refusedLine = (done: number, asked: number, error?: string): string =>
    done === asked
      ? t('transfer.refusedCount', { count: done })
      : [t('transfer.refusePartial', { count: asked - done, done }), error].filter(Boolean).join(' ');

  /** Not a transfer: the matcher's pairs dismissed (undoable), Jev's answers refused (for good). */
  const refuseAll = async (plan: TransferBulkPlan['refuse']): Promise<boolean> => {
    if (!budgetId) return false;
    if (plan.matcherIds.length === 0) {
      // Only Jev's answers: nothing here can be undone, so it is a notice, as for one row.
      const hidden = plan.jev.map((item) => ({ id: item.transaction_id, handle: accept.refuseInFlight([item.transaction_id]) }));
      const { done, error } = await refuseEach(plan.jev);
      const landed = new Set(done);
      for (const { id, handle } of hidden) (landed.has(id) ? handle.done : handle.restore)();
      accept.notice(refusedLine(done.length, plan.jev.length, error));
      return done.length > 0;
    }
    return accept.track(transferHideIds(plan.jev, plan.matcherIds), async () => {
      let dismissed = false;
      let dismissError: string | undefined;
      try {
        await mark({ ...scope, transactionIds: plan.dismissIds, state: 'dismissed' }).unwrap();
        dismissed = true;
      } catch (err) {
        dismissError = apiErrorMessage(err, t('transfer.dismissFailed'));
      }
      const jev = await refuseEach(plan.jev);
      const matcherIds = dismissed ? plan.matcherIds : [];
      const done = jev.done.length + matcherIds.length;
      const error = [dismissError, jev.error].filter(Boolean).join(' ') || undefined;
      return {
        answered: [...jev.done, ...matcherIds],
        // The failures are the error line (their rows come back); the toast says what went through.
        label: t('transfer.refusedCount', { count: done }),
        error,
        undo: () =>
          undoParts(
            [],
            { ids: matcherIds, revert: () => mark({ ...scope, transactionIds: plan.dismissIds, state: null }).unwrap() },
            jev.done.length,
          ),
      };
    });
  };

  return {
    accept: acceptAll,
    refuse: refuseAll,
    /** Leave uncategorized: Jev's answers to the strip as one batch (nothing sent until Done). */
    leave: (plan: TransferBulkPlan['leave']) => accept.skipTransfers(plan.jev),
  };
}
