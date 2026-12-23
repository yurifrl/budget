ALTER TABLE public.payee_renaming_rules
  ADD COLUMN weight integer NOT NULL DEFAULT 0;

CREATE TABLE public.payee_group_steps (
  run_id text COLLATE "C" PRIMARY KEY CHECK (public.is_short_id(run_id)),
  budget_id text COLLATE "C" NOT NULL CHECK (public.is_short_id(budget_id)) REFERENCES public.budgets(id) ON DELETE CASCADE,
  receipt jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
