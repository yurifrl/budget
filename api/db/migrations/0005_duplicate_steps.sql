-- 0004 · Potential duplicates decisions (budget-slqx).
-- One row per "Keep the bank row" or "Not the same" decision, with the state
-- needed to take "Keep" back as one step. Dismissals are normalized away by
-- undone_at; every decision is recorded so the list can hide what the person
-- already answered.
CREATE TABLE public.duplicate_steps (
    id text COLLATE "C" DEFAULT public.gen_short_id() NOT NULL,
    budget_id text COLLATE "C" NOT NULL,
    kind text NOT NULL,
    reconciliation_id text COLLATE "C" NOT NULL,
    bank_transaction_id text COLLATE "C" NOT NULL,
    other_transaction_id text COLLATE "C",
    snapshot jsonb,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    undone_at timestamp with time zone,
    CONSTRAINT duplicate_steps_pkey PRIMARY KEY (id),
    CONSTRAINT duplicate_steps_budget_id_fkey FOREIGN KEY (budget_id) REFERENCES public.budgets(id) ON DELETE CASCADE,
    CONSTRAINT duplicate_steps_reconciliation_id_fkey FOREIGN KEY (reconciliation_id) REFERENCES public.transactions(id) ON DELETE CASCADE,
    CONSTRAINT duplicate_steps_bank_transaction_id_fkey FOREIGN KEY (bank_transaction_id) REFERENCES public.transactions(id) ON DELETE CASCADE,
    CONSTRAINT duplicate_steps_other_transaction_id_fkey FOREIGN KEY (other_transaction_id) REFERENCES public.transactions(id) ON DELETE CASCADE,
    CONSTRAINT duplicate_steps_kind_check CHECK (kind = ANY (ARRAY['keep'::text, 'dismiss'::text])),
    CONSTRAINT duplicate_steps_keep_snapshot_check CHECK (kind <> 'keep' OR snapshot IS NOT NULL),
    CONSTRAINT duplicate_steps_id_short_id CHECK (public.is_short_id(id)),
    CONSTRAINT duplicate_steps_budget_id_short_id CHECK (public.is_short_id(budget_id)),
    CONSTRAINT duplicate_steps_reconciliation_id_short_id CHECK (public.is_short_id(reconciliation_id)),
    CONSTRAINT duplicate_steps_bank_transaction_id_short_id CHECK (public.is_short_id(bank_transaction_id)),
    CONSTRAINT duplicate_steps_other_transaction_id_short_id CHECK (public.is_short_id(other_transaction_id))
);
CREATE INDEX duplicate_steps_budget_idx ON public.duplicate_steps (budget_id);
CREATE INDEX duplicate_steps_live_pair_idx ON public.duplicate_steps (budget_id, reconciliation_id, bank_transaction_id)
    WHERE undone_at IS NULL;
