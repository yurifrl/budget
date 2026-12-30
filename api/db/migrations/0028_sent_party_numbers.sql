-- 0028 · The numbers of both sides of a payment exactly as the bank sent them (budget-k3hh), for the renaming rules that are or were an
-- expression and compare such a text; `name` already is as sent. Everything else keeps reading the normalized columns next to them.
-- Null: not sent, blank or not a text. A side with nothing readable but one of these has a row too. Filled by the sync, and for older
-- rows by the full backfill.
ALTER TABLE public.pluggy_transaction_parties
    ADD COLUMN sent_document text,
    ADD COLUMN sent_bank_code text,
    ADD COLUMN sent_ispb text,
    ADD COLUMN sent_branch text,
    ADD COLUMN sent_account_number text;
