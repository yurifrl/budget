-- 0021 · Approving transfers matched by identity (budget-lm1z). One approval is one step of transfer_assignments, like an
-- assign step; identity_kind tells it apart: the kind of the pairs approved, 'mixed' when they were of several.
ALTER TABLE public.transfer_assignments
    ADD COLUMN identity_kind text,
    ADD CONSTRAINT transfer_assignments_identity_kind_check CHECK (identity_kind = ANY (ARRAY['full'::text, 'weak'::text, 'partial'::text, 'mixed'::text]));

-- The import hint the OTHER row of an approved pair had, for the undo (prev_hint_account_id is the step's own row's).
ALTER TABLE public.transfer_assignment_rows
    ADD COLUMN prev_counterpart_hint_account_id text COLLATE "C",
    ADD CONSTRAINT transfer_assignment_rows_prev_counterpart_hint_short_id CHECK (public.is_short_id(prev_counterpart_hint_account_id));
