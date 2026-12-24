import { useEffect, useState } from 'react';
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
import { suggestionResult, type GroupRequest as Request } from './suggestionResults.logic';

type Completed = (count: number) => void;
type Pending = { id: string; previous?: string | null; input: Request; done: Completed };

const isSuggestion = (action: Request['action'] | undefined) => action === 'suggest' || action === 'suggest_categories';

function progress(action: Request['action'] | undefined, data: Queue | undefined) {
  if (!isSuggestion(action)) return t('group.busy');
  if (data?.status === 'queued') return t('jev.queued');
  return action === 'suggest' ? t('jev.checkingNames') : t('jev.checkingCategories');
}

/** Payees and Categorize share the same budget-wide Temporal job. Only act on
 * a result from this submission. A job started elsewhere still disables writes. */
export function useGroupWork(budgetId: string) {
  const dispatch = useAppDispatch();
  const [pending, setPending] = useState<Pending>();
  const [watching, setWatching] = useState(false);
  const [message, report] = useState('');
  const [failed, setFailed] = useState(false);
  const [lastApplied, setLastApplied] = useState('');
  const [undo, undoState] = useUndoGroupStepMutation();
  const [submit, mutation] = useSubmitGroupMutation();
  const poll = !!pending || watching;
  const query = usePayeeGroupsQuery(
    { budgetId },
    { skip: !budgetId, pollingInterval: poll ? 1800 : 0, refetchOnMountOrArgChange: true, refetchOnReconnect: true },
  );
  const settings = useGetCategorizeSettingsQuery({ budgetId }, { skip: !budgetId });
  const threshold = settings.currentData?.confidence_threshold ?? 0.8;
  const data = query.currentData;
  const working = data?.status === 'queued' || data?.status === 'running';
  useEffect(() => {
    if (working) {
      setWatching(true);
      return;
    }
    if (query.isError || query.isFetching || !data) return;
    setWatching(false);
    if (!pending) return;
    const { id, previous, input, done } = pending;
    // RTK may still have the pre-submit result while the first refresh starts.
    if (id !== data.run_id && previous === data.run_id) return;
    setPending(undefined);
    if (id !== data.run_id || data.status !== 'succeeded') {
      setFailed(true);
      report(t(isSuggestion(input.action) ? 'jev.failed' : 'group.failed'));
      return;
    }
    if (isSuggestion(input.action)) {
      const result = suggestionResult(input, data, threshold);
      report(result.text);
      done(result.count);
      return;
    }
    setLastApplied(id);
    report(t('group.ready'));
    dispatch(
      budgetApi.util.invalidateTags([
        { type: 'Transactions', id: budgetId },
        { type: 'Payees', id: budgetId },
      ]),
    );
    done(0);
  }, [working, pending, query.isFetching, query.isError, data, budgetId, dispatch, threshold]);

  async function run(input: Request, done: Completed) {
    try {
      report('');
      setFailed(false);
      const { run_id } = await submit(input).unwrap();
      setPending({ id: run_id, previous: data?.run_id, input, done });
      void query.refetch();
    } catch (e) {
      setFailed(true);
      report(apiErrorMessage(e, t(isSuggestion(input.action) ? 'jev.startFailed' : 'group.failed')));
      void query.refetch();
    }
  }
  const action = pending?.input.action ?? (mutation.isLoading ? mutation.originalArgs?.action : undefined);
  const busy = working || poll || mutation.isLoading || undoState.isLoading;
  const status = query.isError ? t(poll ? 'jev.interrupted' : 'group.failed') : busy ? progress(action, data) : message;
  const undoLast = () => {
    void undo({ budget_id: budgetId, run_id: lastApplied })
      .unwrap()
      .then(
        (x) => report(t('undo.done', { count: x.restored })),
        (e) => {
          setFailed(true);
          report(apiErrorMessage(e, t('group.failed')));
        },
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
    asking: isSuggestion(action),
    failed: query.isError || failed,
    retry: query.isError ? () => void query.refetch() : undefined,
    lastApplied,
    undoState,
    undoLast: lastApplied && status === t('group.ready') ? undoLast : undefined,
  };
}
