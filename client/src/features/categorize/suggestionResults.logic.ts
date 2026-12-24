import type { submitGroup } from '@shared/contracts/categorize';
import type { z } from '@shared/zod';
import { t } from './i18n';
import { thresholdLabel } from './page.logic';
import { selectionKey, type Queue } from './review.logic';

export type GroupRequest = z.input<typeof submitGroup.input>;

/** Scope the result to this request. Suggestions for other cards survive a
 * targeted run, but must never be counted as new work or mask an empty run. */
export function suggestionResult(input: GroupRequest, queue: Queue, threshold: number) {
  const keys = new Set(input.selections?.map(selectionKey));
  const names = new Set(input.payee_names);
  const category = input.action === 'suggest_categories';
  const results = category
    ? (queue.category_suggestions ?? []).filter((s) => s.category_id && keys.has(selectionKey(s)))
    : queue.suggestions.filter((s) => !names.size || s.members?.every((m) => names.has(m)));
  const confidence = (s: Queue['suggestions'][number]) =>
    category ? (s.category_confidence ?? 0) : (s.confidence ?? 1);
  const visible = results.filter((s) => confidence(s) >= threshold);
  const count = visible.length;
  if (!results.length) {
    return { count, text: category ? t('jev.noCategories') : t('jev.noConsolidations') };
  }
  if (!count) {
    const best = Math.max(...results.map(confidence));
    return { count, text: t('jev.below', { best: thresholdLabel(best), threshold: thresholdLabel(threshold) }) };
  }
  if (category && input.selections?.length === 1) {
    const result = visible[0];
    const label = queue.categories.find((c) => c.id === result.category_id)?.label;
    if (label) return { count, text: t('jev.single', { label, confidence: thresholdLabel(confidence(result)) }) };
  }
  return { count, text: category ? t('review.categoryResults', { count }) : t('jev.consolidationResults', { count }) };
}
