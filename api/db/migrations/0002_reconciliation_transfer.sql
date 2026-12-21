-- 0002 · Reconciliation transfers (budget-8l4p).
-- The other side of a transfer created at a person's explicit request (when no
-- matching row existed) is flagged so the register can tag it and the
-- Potential duplicates tab can pair it with a real imported row later.
ALTER TABLE public.transactions
  ADD COLUMN IF NOT EXISTS reconciliation_transfer boolean NOT NULL DEFAULT false;
