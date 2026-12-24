import { useEffect, useMemo, useState } from 'react';
import { groupDraft } from '@shared/contracts/categorize';
import { usePreviewGroupMutation } from '@/budget/data/api';
import { apiErrorMessage } from '@/platform/api/baseQuery';
import { t } from './i18n';
import type { Rule, Preview } from './review.logic';
export function useReviewPreview(budgetId: string, name: string, rules: Rule[], include: boolean, names?: string[]) {
  const key = JSON.stringify({ budget_id: budgetId, name, rules, include_categorized: include, payee_names: names });
  const draft = useMemo(() => groupDraft.safeParse(JSON.parse(key)), [key]);
  const [request] = usePreviewGroupMutation();
  const [preview, setPreview] = useState<{ key: string; result?: Preview; error?: string }>();
  useEffect(() => {
    if (!draft.success) return;
    let live = true;
    const timer = setTimeout(() => {
      void request(draft.data)
        .unwrap()
        .then(
          (result) => {
            if (live) setPreview({ key, result });
          },
          (err) => {
            if (live) setPreview({ key, error: apiErrorMessage(err, t('group.failed')) });
          },
        );
    }, 300);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [draft, key, request]);
  return {
    draft: draft.data,
    view: preview?.key === key ? preview.result : undefined,
    error: !draft.success ? t('group.invalid') : preview?.key === key ? preview.error : undefined,
  };
}
