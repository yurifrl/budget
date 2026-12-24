-- A suggestion is pending until accepted. The active history supplies the
-- source of an accepted consolidation, including after a later undo.
ALTER TABLE public.payee_merges
  ADD COLUMN source text NOT NULL DEFAULT 'user' CHECK (source IN ('jev', 'user'));

CREATE INDEX payee_merges_active_target_idx
  ON public.payee_merges (budget_id, target_id, created_at DESC)
  WHERE reverted_at IS NULL;
