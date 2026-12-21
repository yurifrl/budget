-- 0007 · Categorize read path indexes.
-- The categorize reads repeatedly resolve uncategorized live rows of one budget
-- by payee (payeeRowsWaitingForTransfer) and scan the same rows as candidates
-- (candidateWaiting). Without this partial index the per-payee queries walk the
-- budget's whole transaction history.
CREATE INDEX transactions_payee_open_idx
    ON public.transactions (budget_id, payee_id, date, id)
    WHERE deleted = false
      AND upcoming = false
      AND category_id IS NULL;
