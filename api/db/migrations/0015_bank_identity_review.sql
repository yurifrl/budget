-- 0015 · Bank identity, after review (budget-x8uj). The tables of 0014 are still empty, so constraints change freely.

-- account_number now keeps the hyphen before a check digit the source marked: '10946-6', '*****1-7', '12345-X'. Without a
-- hyphen ('109466') nobody said whether the last digit is one. This replaces the account_number form described in 0014.
ALTER TABLE public.account_identities
    DROP CONSTRAINT account_identities_account_number_check,
    ADD CONSTRAINT account_identities_account_number_check CHECK (account_number ~ '^[0-9*]+(-[0-9XP*])?$' AND account_number ~ '[0-9XP]');
ALTER TABLE public.transaction_other_parties
    DROP CONSTRAINT transaction_other_parties_account_number_check,
    ADD CONSTRAINT transaction_other_parties_account_number_check CHECK (account_number ~ '^[0-9*]+(-[0-9XP*])?$' AND account_number ~ '[0-9XP]');

-- bank_code and ispb are two names of one bank, so they have one source: whoever sets one sets (or clears) the other. A
-- corrected bank code can then never sit next to the old bank's ISPB. (Dropping the columns drops their CHECKs.)
ALTER TABLE public.account_identities
    DROP COLUMN bank_code_source,
    DROP COLUMN ispb_source,
    ADD COLUMN bank_source text,
    ADD CONSTRAINT account_identities_bank_source_check CHECK (CASE WHEN bank_code IS NULL AND ispb IS NULL THEN coalesce(bank_source, 'user') = 'user' ELSE coalesce(bank_source, '') IN ('bank', 'user') END);

-- What the last sync wrote (today last_synced_payload: date, amount, memo, payee), the baseline that tells a user's edit from
-- a change at the bank. Any provider. NULL until the row is filled.
ALTER TABLE public.connection_transactions
    ADD COLUMN synced_date date,
    ADD COLUMN synced_amount bigint,
    ADD COLUMN synced_memo text,
    ADD COLUMN synced_payee_name text;

-- The budget's own side of paymentData (receiver of money in, payer of money out), in the same stored form as the other
-- party. It is evidence for account_identities and for the person's own documents; matching does not read it.
-- The CHECK on card_number goes: a value in another shape must not stop a transaction from importing.
ALTER TABLE public.pluggy_transactions
    ADD COLUMN own_name text,
    ADD COLUMN own_document text,
    ADD COLUMN own_document_type text,
    ADD COLUMN own_bank_code text,
    ADD COLUMN own_ispb text,
    ADD COLUMN own_branch text,
    ADD COLUMN own_account_number text,
    ADD CONSTRAINT pluggy_transactions_own_document_type_check CHECK (((own_document IS NULL) = (own_document_type IS NULL)) AND (own_document_type = ANY (ARRAY['cpf'::text, 'cnpj'::text]))),
    ADD CONSTRAINT pluggy_transactions_own_document_check CHECK (own_document ~ '[0-9A-Z]' AND CASE own_document_type WHEN 'cpf' THEN own_document ~ '^[0-9*]{11}$' ELSE own_document ~ '^[0-9A-Z*]{12}[0-9*]{2}$' END),
    ADD CONSTRAINT pluggy_transactions_own_bank_code_check CHECK (own_bank_code ~ '^[0-9]{3}$'),
    ADD CONSTRAINT pluggy_transactions_own_ispb_check CHECK (own_ispb ~ '^[0-9]{8}$'),
    ADD CONSTRAINT pluggy_transactions_own_branch_check CHECK (own_branch ~ '^[0-9*]{4}$' AND own_branch ~ '[0-9]'),
    ADD CONSTRAINT pluggy_transactions_own_account_number_check CHECK (own_account_number ~ '^[0-9*]+(-[0-9XP*])?$' AND own_account_number ~ '[0-9XP]');
ALTER TABLE public.pluggy_card_transactions DROP CONSTRAINT pluggy_card_transactions_card_number_check;

-- The typed twin of 0008's index: rows with strong transfer evidence.
CREATE INDEX pluggy_transactions_transfer_evidence_idx
    ON public.pluggy_transactions (budget_id, transaction_id)
    WHERE (coalesce(category, '') ~* '(same person transfer|credit card payment)'
           OR upper(coalesce(operation_type, '')) LIKE '%PAGAMENTO_FATURA%');
