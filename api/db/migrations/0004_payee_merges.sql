-- 0004 · Payee merges (budget-haib): merging one or several payees into a kept one, with the rows that undo it.

CREATE TABLE public.payee_merges (
    id text COLLATE "C" DEFAULT public.gen_short_id() NOT NULL,
    budget_id text COLLATE "C" NOT NULL,
    target_id text COLLATE "C" NOT NULL,
    target_name_before text NOT NULL,
    target_name_after text NOT NULL,
    target_answer_before jsonb,
    target_answer_after jsonb,
    -- [{ id, name, hidden, transaction_count }] of every merged payee, as it was before the merge.
    sources jsonb NOT NULL,
    merged_transactions integer DEFAULT 0 NOT NULL,
    merged_deleted_transactions integer DEFAULT 0 NOT NULL,
    answer_outcome text NOT NULL,
    answer_conflict boolean DEFAULT false NOT NULL,
    rules_created integer DEFAULT 0 NOT NULL,
    rules_moved integer DEFAULT 0 NOT NULL,
    rule_conditions jsonb DEFAULT '[]'::jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    reverted_at timestamp with time zone,
    CONSTRAINT payee_merges_pkey PRIMARY KEY (id),
    CONSTRAINT payee_merges_target_id_fkey FOREIGN KEY (target_id) REFERENCES public.payees(id) ON DELETE CASCADE,
    CONSTRAINT payee_merges_id_short_id CHECK (public.is_short_id(id)),
    CONSTRAINT payee_merges_budget_id_short_id CHECK (public.is_short_id(budget_id)),
    CONSTRAINT payee_merges_target_id_short_id CHECK (public.is_short_id(target_id)),
    CONSTRAINT payee_merges_answer_outcome_check CHECK ((answer_outcome = ANY (ARRAY['kept'::text, 'adopted'::text, 'none'::text, 'conflict'::text])))
);
CREATE INDEX payee_merges_budget_idx ON public.payee_merges (budget_id, created_at DESC);

CREATE TABLE public.payee_merge_transactions (
    merge_id text COLLATE "C" NOT NULL,
    transaction_id text COLLATE "C" NOT NULL,
    budget_id text COLLATE "C" NOT NULL,
    source_payee_id text COLLATE "C" NOT NULL,
    CONSTRAINT payee_merge_transactions_pkey PRIMARY KEY (merge_id, transaction_id),
    CONSTRAINT payee_merge_transactions_merge_id_fkey FOREIGN KEY (merge_id) REFERENCES public.payee_merges(id) ON DELETE CASCADE,
    CONSTRAINT payee_merge_transactions_transaction_id_fkey FOREIGN KEY (transaction_id) REFERENCES public.transactions(id) ON DELETE CASCADE,
    CONSTRAINT payee_merge_transactions_merge_id_short_id CHECK (public.is_short_id(merge_id)),
    CONSTRAINT payee_merge_transactions_transaction_id_short_id CHECK (public.is_short_id(transaction_id)),
    CONSTRAINT payee_merge_transactions_budget_id_short_id CHECK (public.is_short_id(budget_id)),
    CONSTRAINT payee_merge_transactions_source_payee_id_short_id CHECK (public.is_short_id(source_payee_id))
);
CREATE INDEX payee_merge_transactions_budget_idx ON public.payee_merge_transactions (budget_id);

CREATE TABLE public.payee_merge_rows (
    merge_id text COLLATE "C" NOT NULL,
    budget_id text COLLATE "C" NOT NULL,
    table_name text NOT NULL,
    row_id text COLLATE "C" NOT NULL,
    source_payee_id text COLLATE "C" NOT NULL,
    CONSTRAINT payee_merge_rows_pkey PRIMARY KEY (merge_id, table_name, row_id),
    CONSTRAINT payee_merge_rows_merge_id_fkey FOREIGN KEY (merge_id) REFERENCES public.payee_merges(id) ON DELETE CASCADE,
    CONSTRAINT payee_merge_rows_merge_id_short_id CHECK (public.is_short_id(merge_id)),
    CONSTRAINT payee_merge_rows_budget_id_short_id CHECK (public.is_short_id(budget_id)),
    CONSTRAINT payee_merge_rows_source_payee_id_short_id CHECK (public.is_short_id(source_payee_id)),
    CONSTRAINT payee_merge_rows_table_check CHECK ((table_name = ANY (ARRAY[
      'subtransactions'::text,
      'scheduled_transactions'::text,
      'scheduled_subtransactions'::text,
      'txn_repeat_rules'::text,
      'payee_locations'::text,
      'transfer_assignments'::text,
      'transfer_payee_former_names'::text
    ])))
);
CREATE INDEX payee_merge_rows_budget_idx ON public.payee_merge_rows (budget_id);

CREATE TABLE public.payee_merge_rules (
    merge_id text COLLATE "C" NOT NULL,
    budget_id text COLLATE "C" NOT NULL,
    rule_id text COLLATE "C" NOT NULL,
    action text NOT NULL,
    source_payee_id text COLLATE "C",
    match_type text NOT NULL,
    condition text NOT NULL,
    CONSTRAINT payee_merge_rules_pkey PRIMARY KEY (merge_id, rule_id),
    CONSTRAINT payee_merge_rules_merge_id_fkey FOREIGN KEY (merge_id) REFERENCES public.payee_merges(id) ON DELETE CASCADE,
    CONSTRAINT payee_merge_rules_merge_id_short_id CHECK (public.is_short_id(merge_id)),
    CONSTRAINT payee_merge_rules_budget_id_short_id CHECK (public.is_short_id(budget_id)),
    CONSTRAINT payee_merge_rules_rule_id_short_id CHECK (public.is_short_id(rule_id)),
    CONSTRAINT payee_merge_rules_source_payee_id_short_id CHECK (public.is_short_id(source_payee_id)),
    CONSTRAINT payee_merge_rules_action_check CHECK ((action = ANY (ARRAY['created'::text, 'moved'::text])))
);
CREATE INDEX payee_merge_rules_budget_idx ON public.payee_merge_rules (budget_id);
