-- A directory undo must also revert the weights, aliases and standing answer
-- written by the same Categorize operation. A batch has one receipt per run.
ALTER TABLE public.payee_merges
  ADD COLUMN group_run_id text COLLATE "C" CHECK (public.is_short_id(group_run_id))
    REFERENCES public.payee_group_steps(run_id) ON DELETE SET NULL;
CREATE INDEX payee_merges_group_run_idx ON public.payee_merges (group_run_id)
  WHERE group_run_id IS NOT NULL;

UPDATE public.payee_merges m SET group_run_id = changes.run_id
  FROM (
    SELECT s.run_id, s.budget_id, change->>'mergeId' AS merge_id
      FROM public.payee_group_steps s
      CROSS JOIN LATERAL jsonb_array_elements(coalesce(s.receipt->'changes', jsonb_build_array(s.receipt))) AS change
  ) changes
 WHERE m.budget_id = changes.budget_id AND m.id = changes.merge_id AND m.reverted_at IS NULL;
