-- Payee metadata rules (budget-zywt): a renaming rule may be a jq-subset expression ('metadata') evaluated on a row's
-- original data. A synced row's original data is its provider object, already kept in connection_transactions.raw_payload;
-- a statement row's is the parsed statement row the import sends, kept here (null for every other row).
ALTER TABLE public.transactions ADD COLUMN metadata jsonb;

ALTER TABLE public.payee_renaming_rules DROP CONSTRAINT payee_renaming_rules_match_type_check;
ALTER TABLE public.payee_renaming_rules ADD CONSTRAINT payee_renaming_rules_match_type_check
  CHECK ((match_type = ANY (ARRAY['is'::text, 'contains'::text, 'starts_with'::text, 'ends_with'::text, 'metadata'::text])));
