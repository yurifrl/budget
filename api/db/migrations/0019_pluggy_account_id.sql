-- 0019 · Which bank account a Pluggy row came from (budget-x3nm). A row can be moved to another account and an account can be
-- linked to another bank account, so transactions.account_id does not say it; only rows of the linked bank account may tell
-- who holds an account. (0017 and 0018 are reserved for other work; nothing here depends on them.)
ALTER TABLE public.pluggy_transactions
    -- accountId, Pluggy's own id (accounts.external_account_id of the linked account).
    ADD COLUMN pluggy_account_id text;
UPDATE public.pluggy_transactions p
   SET pluggy_account_id = cs.raw_payload->>'accountId'
  FROM public.connection_transactions cs
 WHERE cs.transaction_id = p.transaction_id;
CREATE INDEX pluggy_transactions_account_idx ON public.pluggy_transactions (budget_id, pluggy_account_id);
