-- 0006 · Transfer counterpart lookup index (budget-oe8f).
-- freeCounterpart() looks for a live, still-unlinked row with the exact opposite
-- amount inside the date window; without this index every inflow scans the
-- budget's whole transaction history.
CREATE INDEX transactions_transfer_counterpart_idx
    ON public.transactions (budget_id, amount, date)
    WHERE deleted = false
      AND upcoming = false
      AND transfer_account_id IS NULL
      AND transfer_transaction_id IS NULL;
