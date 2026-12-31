-- 0036 · The pair a category answer took apart, as it was (budget-5xyw): the account and amount of the row, the account and payee
-- of its other side (`counterpart_id`). The undo links the two again only while they still are like that. All null: the step took no
-- pair apart, or is older than this file. No foreign keys, like the other `prev_*` columns: they are only compared with
-- the rows, never followed.
ALTER TABLE public.transfer_assignment_rows
    ADD COLUMN prev_account_id text COLLATE "C",
    ADD COLUMN prev_amount bigint,
    ADD COLUMN prev_counterpart_account_id text COLLATE "C",
    ADD COLUMN prev_counterpart_payee_id text COLLATE "C",
    ADD CONSTRAINT transfer_assignment_rows_prev_account_id_short_id CHECK (public.is_short_id(prev_account_id)),
    ADD CONSTRAINT transfer_assignment_rows_prev_counterpart_account_short_id CHECK (public.is_short_id(prev_counterpart_account_id)),
    ADD CONSTRAINT transfer_assignment_rows_prev_counterpart_payee_short_id CHECK (public.is_short_id(prev_counterpart_payee_id));
