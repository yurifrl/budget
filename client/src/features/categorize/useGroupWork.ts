import { useEffect, useRef, useState } from 'react';
import {
  budgetApi,
  useGetCategorizeSettingsQuery,
  usePayeeGroupsQuery,
  useSubmitGroupMutation,
  useUndoGroupStepMutation,
} from '@/budget/data/api';
import { apiErrorMessage } from '@/platform/api/baseQuery';
import { useAppDispatch } from '@/state/hooks';
import { t } from './i18n';
import type { Queue } from './review.logic';

type Completed = (data: Queue) => void;

/** Payees and Categorize share the same budget-wide Temporal job. Only act on
 * a result from this submission. A job started elsewhere still disables writes. */
export function useGroupWork(budgetId: string) {
  const dispatch = useAppDispatch();
  const [poll, setPoll] = useState(false);
  const [message, report] = useState('');
  const [lastApplied, setLastApplied] = useState('');
  const [undo, undoState] = useUndoGroupStepMutation();
  const [submit, mutation] = useSubmitGroupMutation();
  const pending = useRef<{ id: string; previous?: string | null; write: boolean; done: Completed } | null>(null);
  const query = usePayeeGroupsQuery(
    { budgetId },
    { skip: !budgetId, pollingInterval: poll ? 1800 : 0, refetchOnMountOrArgChange: true },
  );
  const settings = useGetCategorizeSettingsQuery({ budgetId }, { skip: !budgetId });
  const threshold = settings.currentData?.confidence_threshold ?? 0.8;
  const data = query.currentData;
  const working = data?.status === 'queued' || data?.status === 'running';
  useEffect(() => {
    if (working) {
      setPoll(true);
      return;
    }
    if (!poll || query.isFetching || !data) return;
    const job = pending.current;
    // RTK may still have the pre-submit result while the first refresh starts.
    if (job && job.id !== data.run_id && job.previous === data.run_id) return;
    pending.current = null;
    setPoll(false);
    if (!job) return;
    if (job.id !== data.run_id || data.status !== 'succeeded') {
      report(t('group.failed'));
      return;
    }
    if (job.write) {
      setLastApplied(job.id);
      report(t('group.ready'));
      dispatch(
        budgetApi.util.invalidateTags([
          { type: 'Transactions', id: budgetId },
          { type: 'Payees', id: budgetId },
        ]),
      );
    }
    job.done(data);
  }, [working, poll, query.isFetching, data, budgetId, dispatch]);

  async function run(input: Parameters<typeof submit>[0], done: Completed) {
    try {
      report('');
      const { run_id } = await submit(input).unwrap();
      pending.current = {
        id: run_id,
        previous: data?.run_id,
        write: input.action === 'merge' || input.action === 'apply',
        done,
      };
      void query.refetch();
      setPoll(true);
    } catch (e) {
      report(apiErrorMessage(e, t('group.failed')));
    }
  }
  const busy = working || poll || mutation.isLoading || undoState.isLoading;
  const status = query.isError
    ? t('group.failed')
    : busy
      ? pending.current?.write
        ? t('group.busy')
        : t('review.working')
      : message;
  const undoLast = () => {
    void undo({ budget_id: budgetId, run_id: lastApplied })
      .unwrap()
      .then(
        (x) => report(t('undo.done', { count: x.restored })),
        (e) => report(apiErrorMessage(e, t('group.failed'))),
      );
  };
  return {
    run,
    report,
    status,
    settings,
    threshold,
    query,
    data,
    busy,
    lastApplied,
    undoState,
    undoLast: lastApplied && status === t('group.ready') ? undoLast : undefined,
  };
}
