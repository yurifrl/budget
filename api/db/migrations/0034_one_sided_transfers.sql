-- 0034 · A transfer that waits for its other side (budget-hl7l): a row with `transfer_account_id` and no `transfer_transaction_id`.
-- It is linked to the other side when that arrives, and undoing that link makes it a transfer to this account without another
-- side again. Null for a row that was not a transfer before the link, and for the links made before.
ALTER TABLE public.transfer_links
    ADD COLUMN prev_transfer_account_id text COLLATE "C",
    ADD CONSTRAINT transfer_links_prev_transfer_account_id_short_id CHECK (public.is_short_id(prev_transfer_account_id));

-- Such a row is also a free counterpart (`freeCounterpart`), so the index of 0006 covers it.
DROP INDEX public.transactions_transfer_counterpart_idx;
CREATE INDEX transactions_transfer_counterpart_idx
    ON public.transactions (budget_id, amount, date)
    WHERE deleted = false
      AND upcoming = false
      AND transfer_transaction_id IS NULL;

-- Those that exist now wait for the person: linking one by itself could change the figures of past months unseen. `manual` is the
-- mark of a pair somebody took apart, which the app offers and never links on its own. A row that has a mark keeps it.
INSERT INTO public.transfer_marks (transaction_id, budget_id, state)
SELECT id, budget_id, 'manual' FROM public.transactions
 WHERE transfer_account_id IS NOT NULL AND transfer_transaction_id IS NULL AND NOT deleted AND NOT upcoming
ON CONFLICT (transaction_id) DO NOTHING;
