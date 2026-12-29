/** The stored rows a field rule holds for, asked while it is being written: only for a rule that could be saved, a moment after the last change. */

import { useEffect, useState } from 'react';

import { useFieldRuleMatchesMutation, type FieldRuleMatches } from '@/budget/data/api';
import { apiErrorMessage } from '@/platform/api/baseQuery';

import { fieldRuleProblem } from '@/domain/fieldRule';
import { t } from './i18n';

export type MatchesView = { state: 'none' } | { state: 'loading' } | { state: 'ready'; matches: FieldRuleMatches } | { state: 'failed'; message: string };

/** Whose rule it is, for the rows it would take from other payees. */
export interface TriedRule {
  payeeId?: string;
  /** The stored rule being changed. */
  ruleId?: string;
  weight?: number;
}

export function useFieldRuleMatches(budgetId: string, condition: string, { payeeId, ruleId, weight }: TriedRule): MatchesView {
  const [request] = useFieldRuleMatchesMutation();
  const [answer, setAnswer] = useState<{ asked: string; view: MatchesView } | null>(null);
  const asked = JSON.stringify([condition, payeeId, ruleId, weight]);
  const valid = fieldRuleProblem(condition) === null;
  useEffect(() => {
    if (!valid || !budgetId) return;
    let live = true;
    const show = (view: MatchesView) => {
      if (live) setAnswer({ asked, view });
    };
    const timer = setTimeout(() => {
      request({ budgetId, condition, payeeId, ruleId, weight })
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
  }, [asked, budgetId, condition, payeeId, request, ruleId, valid, weight]);
  if (!valid) return { state: 'none' };
  return answer?.asked === asked ? answer.view : { state: 'loading' };
}
