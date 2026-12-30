-- 0026 · The import hint a row had when it was linked (budget-lm1z). Linking removes the hint; taking the link back restores it,
-- like the payee and the category, so the pair is judged again as it was. Null for the links made before.
ALTER TABLE public.transfer_links
    ADD COLUMN prev_hint_account_id text COLLATE "C",
    ADD CONSTRAINT transfer_links_prev_hint_account_id_short_id CHECK (public.is_short_id(prev_hint_account_id));
