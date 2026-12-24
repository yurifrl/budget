-- Older clients kept proposals only in the last job result. Preserve the
-- visible consolidations before a category-only request creates a review row.
-- Category defaults and transaction assignments are independent of proposals.
WITH latest AS (
  SELECT DISTINCT ON (subject_key) subject_key, result
  FROM jobs.job_runs
  WHERE job_type = 'payee_group' AND status = 'succeeded'
  ORDER BY subject_key, created_at DESC
)
INSERT INTO public.payee_review (budget_id, merges)
SELECT b.id,
       jsonb_agg((item - 'category_confidence') || '{"category_id":null}'::jsonb ORDER BY n)
FROM latest j
JOIN public.budgets b ON b.id = j.subject_key
CROSS JOIN LATERAL jsonb_array_elements(
  CASE WHEN jsonb_typeof(j.result->'suggestions') = 'array'
       THEN j.result->'suggestions' ELSE '[]'::jsonb END
) WITH ORDINALITY AS suggestion(item,n)
WHERE jsonb_typeof(item->'confidence') = 'number'
  AND jsonb_typeof(item->'name') = 'string'
  AND item->'rules'->0 IS NOT NULL
  AND item->'members'->1 IS NOT NULL
GROUP BY b.id
ON CONFLICT (budget_id) DO NOTHING;
