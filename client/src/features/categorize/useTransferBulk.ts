/**
 * The Transfers tab's bulk actions (the selection bar), each ONE step with one
 * toast on the page's accept flow, for a selection of either kind or both:
 *
 * - Accept: Jev's answers go through the categorize accept (chunked), the
 *   matcher's sure pairs through one link request. Undo reverses both: the
 *   categorize undo for Jev's rows, an unlink for the matcher's.
 * - Not a transfer: the matcher's pairs are dismissed in one request (Undo
 *   clears the mark); Jev's answers are refused one request each, and a
 *   refusal has no way back on the server, so the bar asked first. When the
 *   dismissal went through, the step's Undo brings those pairs back and says
 *   how many of Jev's stay refused; when nothing undoable went through (only
 *   Jev's rows, or the dismissal failed) the step is a plain notice, no Undo.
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
import { TRANSFER_LINKS_MAX } from '@shared/contracts/budget';

import type { TrackedUndo } from './accept.logic';
import { t } from './i18n';
import { transferAcceptError, transferDecisions, type TransferItem } from './transfer.logic';
import {
  chunked,
  matcherHideId,
  refuseOutcome,
  transferHideIds,
  type TransferBulkPlan,
} from './transferSelection.logic';
import { acceptInChunks, undoInChunks, undoOutcome } from './undo.logic';
import type { CategorizeAccept } from './useCategorizeAccept';

type Accept = Pick<CategorizeAccept, 'track' | 'skipTransfers'>;

export function useTransferBulk({ budgetId, accept }: { budgetId: string | null; accept: Accept }) {
  const [acceptRows] = useAcceptCategorizeMutation();
  const [undoRows] = useUndoCategorizeMutation();
  const [link] = useLinkTransfersMutation();
  const [unlink] = useUnlinkTransfersMutation();
  const [mark] = useMarkTransfersMutation();
  const [refuse] = useRefuseCategorizeTransferMutation();
  const scope = { budgetId: budgetId ?? '' };

  /**
   * Undo a step: Jev's accepted rows through the categorize undo, the matcher
   * part through its own request. What was not undone (rows not reached, a
   * failed request) comes back as `retry`, to stay on top of the stack.
   */
  const undoParts = async (
    jevIds: readonly string[],
    matcher: { ids: readonly string[]; revert: () => Promise<unknown> } | null,
    kept: number,
  ): Promise<TrackedUndo> => {
    const restored: string[] = [];
    const problems: string[] = [];
    let jevLeft: string[] = [];
    let matcherLeft: typeof matcher = null;
    if (jevIds.length > 0) {
      const summary = await undoInChunks(jevIds, (chunk) => undoRows({ ...scope, transactionIds: chunk }).unwrap());
      restored.push(...summary.restored, ...summary.alreadyRestored);
      jevLeft = summary.remaining;
      const outcome = undoOutcome(summary);
      if (outcome.tone === 'problem') problems.push(outcome.text);
    }
    if (matcher && matcher.ids.length > 0) {
      try {
        await matcher.revert();
        restored.push(...matcher.ids.map(matcherHideId));
      } catch (err) {
        matcherLeft = matcher;
        problems.push(apiErrorMessage(err, t('transfer.undoMatcherFailed')));
      }
    }
    const lines = problems.length > 0 ? problems : [t('undo.done', { count: restored.length })];
    if (kept > 0) lines.push(t('transfer.refuseKept', { count: kept }));
    const left = [...jevLeft, ...(matcherLeft?.ids.map(matcherHideId) ?? [])];
    return {
      restored,
      message: lines.join(' '),
      tone: problems.length > 0 ? 'problem' : 'ok',
      retry: left.length > 0 ? { ids: left, undo: () => undoParts(jevLeft, matcherLeft, kept) } : undefined,
    };
  };

  /** Accept: Jev's answers linked to the accounts they name, the matcher's sure pairs linked. */
  const acceptAll = (plan: TransferBulkPlan['accept']): Promise<boolean> =>
    accept.track(
      transferHideIds(
        plan.jev,
        plan.matcher.map((row) => row.id),
      ),
      async () => {
        const errors: string[] = [];
        const jevDone: CategorizeDecisionItem[] = [];
        if (plan.jev.length > 0) {
          try {
            await acceptInChunks(transferDecisions(plan.jev), (items) => acceptRows({ ...scope, items }).unwrap(), jevDone);
          } catch (err) {
            errors.push(transferAcceptError(err) ?? apiErrorMessage(err, t('error.accept')));
          }
        }
        // The link contract caps a request and is all-or-nothing: chunk it, stop at the
        // first failed chunk, keep what went through.
        const matcherIds: string[] = [];
        const linked: string[] = [];
        for (const chunk of chunked(plan.matcher, TRANSFER_LINKS_MAX)) {
          try {
            linked.push(...(await link({ ...scope, links: chunk.map((row) => row.link) }).unwrap()).linked);
            matcherIds.push(...chunk.map((row) => row.id));
          } catch (err) {
            errors.push(apiErrorMessage(err, t('transfer.linkFailed')));
            break;
          }
        }
        const jevIds = jevDone.map((item) => item.transaction_id);
        return {
          answered: [...jevIds, ...matcherIds.map(matcherHideId)],
          label: t('transfer.linkedCount', { count: jevIds.length + matcherIds.length }),
          error: errors.length > 0 ? errors.join(' ') : undefined,
          undo: () =>
            undoParts(jevIds, { ids: matcherIds, revert: () => unlink({ ...scope, transactionIds: linked }).unwrap() }, 0),
        };
      },
    );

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

  /**
   * Not a transfer: the matcher's pairs dismissed (undoable), Jev's answers
   * refused (for good). With nothing undoable through (only Jev's rows, or the
   * dismissal failed) it ends as a plain notice: no stack entry, no Undo.
   */
  const refuseAll = (plan: TransferBulkPlan['refuse']): Promise<boolean> =>
    accept.track(transferHideIds(plan.jev, plan.matcherIds), async () => {
      let dismissed = false;
      let dismissError: string | undefined;
      if (plan.dismissIds.length > 0) {
        try {
          await mark({ ...scope, transactionIds: plan.dismissIds, state: 'dismissed' }).unwrap();
          dismissed = true;
        } catch (err) {
          dismissError = apiErrorMessage(err, t('transfer.dismissFailed'));
        }
      }
      const jev = await refuseEach(plan.jev);
      const outcome = refuseOutcome({
        matcherIds: plan.matcherIds,
        dismissed,
        jevAsked: plan.jev.length,
        jevDone: jev.done,
        errors: [dismissError, jev.error],
      });
      const dismissedIds = outcome.undoableMatcherIds;
      return {
        answered: outcome.answered,
        label: outcome.label,
        error: outcome.error,
        undo:
          dismissedIds.length > 0
            ? () =>
                undoParts(
                  [],
                  { ids: dismissedIds, revert: () => mark({ ...scope, transactionIds: plan.dismissIds, state: null }).unwrap() },
                  jev.done.length,
                )
            : undefined,
      };
    });

  return {
    accept: acceptAll,
    refuse: refuseAll,
    /** Leave uncategorized: Jev's answers to the strip as one batch (nothing sent until Done). */
    leave: (plan: TransferBulkPlan['leave']) => accept.skipTransfers(plan.jev),
  };
}
