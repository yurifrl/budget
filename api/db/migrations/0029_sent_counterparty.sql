-- 0029 · The other party exactly as the parser of a statement file wrote it (budget-k3hh), for the renaming rules that are or were an
-- expression. transaction_other_parties keeps the normalized reading, which also takes what the parser missed from the description.
-- Null: not there, blank or not a text. Filled by the import, and for older rows by the statement backfill at worker start.
ALTER TABLE public.statement_rows
    ADD COLUMN counterparty_name text,
    ADD COLUMN counterparty_document text,
    ADD COLUMN counterparty_agency text,
    ADD COLUMN counterparty_account text;
