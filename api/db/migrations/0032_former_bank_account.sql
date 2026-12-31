-- 0032 · The bank account a Pluggy row belonged to before its bank was connected again with new ids (budget-8c23). Written when the
-- row takes over its new id: it says that the two are one account, for the rows a later pull brings.
ALTER TABLE public.pluggy_transactions
    -- The pluggy_account_id before the present one.
    ADD COLUMN pluggy_former_account_id text;
