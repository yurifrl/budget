-- 0027 · Renaming rules that are or were an expression, judged both ways (budget-k3hh). The expression over the bank's JSON decides;
-- the same expression over the typed columns takes over when the JSON is deleted (budget-wsl8). Every sync and import compares the
-- two and adds up here. One row per rule, for the expression it has now; it says nothing about the rows it counted.
CREATE TABLE public.rename_rule_shadow (
    rule_id text COLLATE "C" NOT NULL,
    budget_id text COLLATE "C" NOT NULL,
    expression text NOT NULL,
    -- Rows judged (one that is judged again by a later sync counts again), and of them:
    judged bigint NOT NULL,
    -- the columns hold and the JSON does not; the other way round; and the row would get another payee.
    takes bigint NOT NULL,
    loses bigint NOT NULL,
    other_payee bigint NOT NULL,
    since timestamp with time zone DEFAULT now() NOT NULL,
    last_judged_at timestamp with time zone DEFAULT now() NOT NULL,
    last_difference_at timestamp with time zone,
    CONSTRAINT rename_rule_shadow_pkey PRIMARY KEY (rule_id),
    CONSTRAINT rename_rule_shadow_budget_id_fkey FOREIGN KEY (budget_id) REFERENCES public.budgets(id) ON DELETE CASCADE,
    CONSTRAINT rename_rule_shadow_rule_id_short_id CHECK (public.is_short_id(rule_id)),
    CONSTRAINT rename_rule_shadow_budget_id_short_id CHECK (public.is_short_id(budget_id))
);
CREATE INDEX rename_rule_shadow_budget_idx ON public.rename_rule_shadow (budget_id);
