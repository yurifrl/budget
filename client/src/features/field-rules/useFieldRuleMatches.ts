/** The stored rows a field rule holds for, asked while it is being written: only for a rule that could be saved, a moment after the last change. */

import { useEffect, useState } from 'react';

import { useFieldRuleMatchesMutation, type FieldRuleMatches } from '@/budget/data/api';
import { apiErrorMessage } from '@/platform/api/baseQuery';

import { fieldRuleProblem } from '@/domain/fieldRule';
import { t } from './i18n';

export type MatchesView = { state: 'none' } | { state: 'loading' } | { state: 'ready'; matches: FieldRuleMatches } | { state: 'failed'; message: string };

export function useFieldRuleMatches(budgetId: string, condition: string): MatchesView {
  const [request] = useFieldRuleMatchesMutation();
  const [answer, setAnswer] = useState<{ condition: string; view: MatchesView } | null>(null);
  const valid = fieldRuleProblem(condition) === null;
  useEffect(() => {
    if (!valid || !budgetId) return;
    let live = true;
    const show = (view: MatchesView) => {
      if (live) setAnswer({ condition, view });
    };
    const timer = setTimeout(() => {
      request({ budgetId, condition })
        .unwrap()
        .then(
          (matches) => show({ state: 'ready', matches }),
          (err) => show({ state: 'failed', message: apiErrorMessage(err, t('preview.failed')) }),
        );
    }, 350);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [budgetId, condition, request, valid]);
  if (!valid) return { state: 'none' };
  return answer?.condition === condition ? answer.view : { state: 'loading' };
}
