-- 0035 · Bank rows the bank no longer sends (budget-2qhi). `missing_since`: when a complete answer first lacked the row; null once
-- it is sent again. The sync deletes a row only when an answer at least a day later lacks it too. `removed_by_sync`: that delete
-- was the sync's, not a person's, so the row comes back when the bank sends it again. Rows deleted before this stay deleted:
-- nothing says who deleted them.
ALTER TABLE public.connection_transactions
    ADD COLUMN missing_since timestamp with time zone,
    ADD COLUMN removed_by_sync boolean NOT NULL DEFAULT false;
CREATE INDEX connection_transactions_missing_idx ON public.connection_transactions (budget_id) WHERE missing_since IS NOT NULL;
