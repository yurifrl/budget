-- Record how a confirmed payee was formed, independently of its default category.
ALTER TABLE public.payees ADD COLUMN group_source text CHECK (group_source IN ('jev', 'user'));

-- A category lookup (or accepting one merge) must not replace the merge queue.
-- Keep only the current proposals for a budget, without storing bank evidence.
CREATE TABLE public.payee_review (
  budget_id text COLLATE "C" PRIMARY KEY CHECK (public.is_short_id(budget_id))
    REFERENCES public.budgets(id) ON DELETE CASCADE,
  merges jsonb NOT NULL DEFAULT '[]'::jsonb,
  categories jsonb NOT NULL DEFAULT '{}'::jsonb
);
