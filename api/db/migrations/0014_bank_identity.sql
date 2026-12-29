-- 0014 · Bank identity (budget-x8uj, epic budget-xqov): typed columns for what the bank says about a row, next to the JSON
-- (connection_transactions.raw_payload / last_synced_payload, transactions.metadata), which stays written until a later
-- migration drops it.
--
-- Three layers:
--   source      what one source alone has: pluggy_transactions, pluggy_card_transactions (a new provider adds its own
--               tables), statement_rows (imported files);
--   normalized  who is who, the same for every source: account_identities, transaction_other_parties. Matching reads
--               only this layer;
--   ledger      transactions, accounts: unchanged.
--
-- Stored form of the identity fields (written only through shared/src/domain/bank-identity.ts, compared by its
-- compareIdentity): no punctuation, one character per position, '*' for a position the bank hid. A value with no visible
-- position is stored as NULL ("not sent").
--   document        cpf: 11 of [0-9*]; cnpj: 14, letters allowed in the first 12 (alphanumeric CNPJ, July 2026).
--                   '***.***.**8-44' -> '********844', '**.***.***/***1-27' -> '***********127'
--   bank_code       COMPE, 3 digits, never hidden ('001')
--   ispb            8 digits, never hidden ('00000000' is Banco do Brasil)
--   branch          4 of [0-9*], zero-padded, without its check digit ('1' -> '0001', '1234-5' -> '1234')
--   account_number  check digit included, no hyphen, no leading zeros, last position may be X
--                   ('00109466' and '10946-6' -> '109466', '*****1-7' -> '*****17')

-- ---- normalized layer --------------------------------------------------------

-- Whose account it is, at which bank. 1:1 with accounts and apart from it: the account reads are SELECT a.*, which would
-- put a document number in every accounts response.
-- <field>_source says who gave the value: 'bank' (sync may replace it) or 'user' (sync must not). A NULL value with source
-- 'user' is a value the user removed; it stays removed.
CREATE TABLE public.account_identities (
    account_id text COLLATE "C" NOT NULL,
    budget_id text COLLATE "C" NOT NULL,
    document text,
    document_type text,
    document_source text,
    bank_code text,
    bank_code_source text,
    ispb text,
    ispb_source text,
    branch text,
    branch_source text,
    account_number text,
    account_number_source text,
    holder_name text,
    holder_name_source text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT account_identities_pkey PRIMARY KEY (account_id),
    CONSTRAINT account_identities_account_id_fkey FOREIGN KEY (account_id) REFERENCES public.accounts(id) ON DELETE CASCADE,
    CONSTRAINT account_identities_account_id_short_id CHECK (public.is_short_id(account_id)),
    CONSTRAINT account_identities_budget_id_short_id CHECK (public.is_short_id(budget_id)),
    CONSTRAINT account_identities_document_type_check CHECK (((document IS NULL) = (document_type IS NULL)) AND (document_type = ANY (ARRAY['cpf'::text, 'cnpj'::text]))),
    CONSTRAINT account_identities_document_check CHECK (document ~ '[0-9A-Z]' AND CASE document_type WHEN 'cpf' THEN document ~ '^[0-9*]{11}$' ELSE document ~ '^[0-9A-Z*]{12}[0-9*]{2}$' END),
    CONSTRAINT account_identities_bank_code_check CHECK (bank_code ~ '^[0-9]{3}$'),
    CONSTRAINT account_identities_ispb_check CHECK (ispb ~ '^[0-9]{8}$'),
    CONSTRAINT account_identities_branch_check CHECK (branch ~ '^[0-9*]{4}$' AND branch ~ '[0-9]'),
    CONSTRAINT account_identities_account_number_check CHECK (account_number ~ '^[0-9*]*[0-9X*]$' AND account_number ~ '[0-9X]'),
    -- Per field: a value has a source, and only the user can leave a source without a value.
    CONSTRAINT account_identities_document_source_check CHECK (CASE WHEN document IS NULL THEN coalesce(document_source, 'user') = 'user' ELSE coalesce(document_source, '') IN ('bank', 'user') END),
    CONSTRAINT account_identities_bank_code_source_check CHECK (CASE WHEN bank_code IS NULL THEN coalesce(bank_code_source, 'user') = 'user' ELSE coalesce(bank_code_source, '') IN ('bank', 'user') END),
    CONSTRAINT account_identities_ispb_source_check CHECK (CASE WHEN ispb IS NULL THEN coalesce(ispb_source, 'user') = 'user' ELSE coalesce(ispb_source, '') IN ('bank', 'user') END),
    CONSTRAINT account_identities_branch_source_check CHECK (CASE WHEN branch IS NULL THEN coalesce(branch_source, 'user') = 'user' ELSE coalesce(branch_source, '') IN ('bank', 'user') END),
    CONSTRAINT account_identities_account_number_source_check CHECK (CASE WHEN account_number IS NULL THEN coalesce(account_number_source, 'user') = 'user' ELSE coalesce(account_number_source, '') IN ('bank', 'user') END),
    CONSTRAINT account_identities_holder_name_source_check CHECK (CASE WHEN holder_name IS NULL THEN coalesce(holder_name_source, 'user') = 'user' ELSE coalesce(holder_name_source, '') IN ('bank', 'user') END)
);
CREATE INDEX account_identities_budget_idx ON public.account_identities (budget_id);
CREATE CONSTRAINT TRIGGER budget_revision_bump AFTER INSERT OR DELETE OR UPDATE ON public.account_identities DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.budget_revision_bump();

-- The other side of a transaction: the payer of money in, the receiver of money out. At most one row per transaction.
CREATE TABLE public.transaction_other_parties (
    transaction_id text COLLATE "C" NOT NULL,
    budget_id text COLLATE "C" NOT NULL,
    direction text NOT NULL,
    name text,
    document text,
    document_type text,
    bank_code text,
    ispb text,
    branch text,
    account_number text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT transaction_other_parties_pkey PRIMARY KEY (transaction_id),
    CONSTRAINT transaction_other_parties_transaction_id_fkey FOREIGN KEY (transaction_id) REFERENCES public.transactions(id) ON DELETE CASCADE,
    CONSTRAINT transaction_other_parties_transaction_id_short_id CHECK (public.is_short_id(transaction_id)),
    CONSTRAINT transaction_other_parties_budget_id_short_id CHECK (public.is_short_id(budget_id)),
    CONSTRAINT transaction_other_parties_direction_check CHECK (direction = ANY (ARRAY['payer'::text, 'receiver'::text])),
    CONSTRAINT transaction_other_parties_document_type_check CHECK (((document IS NULL) = (document_type IS NULL)) AND (document_type = ANY (ARRAY['cpf'::text, 'cnpj'::text]))),
    CONSTRAINT transaction_other_parties_document_check CHECK (document ~ '[0-9A-Z]' AND CASE document_type WHEN 'cpf' THEN document ~ '^[0-9*]{11}$' ELSE document ~ '^[0-9A-Z*]{12}[0-9*]{2}$' END),
    CONSTRAINT transaction_other_parties_bank_code_check CHECK (bank_code ~ '^[0-9]{3}$'),
    CONSTRAINT transaction_other_parties_ispb_check CHECK (ispb ~ '^[0-9]{8}$'),
    CONSTRAINT transaction_other_parties_branch_check CHECK (branch ~ '^[0-9*]{4}$' AND branch ~ '[0-9]'),
    CONSTRAINT transaction_other_parties_account_number_check CHECK (account_number ~ '^[0-9*]*[0-9X*]$' AND account_number ~ '[0-9X]')
);
CREATE INDEX transaction_other_parties_budget_idx ON public.transaction_other_parties (budget_id);
CREATE CONSTRAINT TRIGGER budget_revision_bump AFTER INSERT OR DELETE OR UPDATE ON public.transaction_other_parties DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.budget_revision_bump();

-- ---- source layer: Pluggy ----------------------------------------------------
-- Text is stored as Pluggy sent it (no CHECK on its enums: a new value must not fail a sync). Amounts are milliunits with
-- Pluggy's own sign (a card purchase is positive).

CREATE TABLE public.pluggy_transactions (
    transaction_id text COLLATE "C" NOT NULL,
    budget_id text COLLATE "C" NOT NULL,
    -- `date` with its time of day: the matcher's order within a day.
    bank_time timestamp with time zone,
    -- `order`: position within the day.
    day_order integer,
    type text,
    status text,
    description_raw text,
    category text,
    -- categoryId, Pluggy's own code (not one of this app's ids).
    pluggy_category_id text,
    operation_type text,
    operation_type_additional_info text,
    provider_code text,
    currency_code text,
    amount_in_account_currency bigint,
    balance bigint,
    -- paymentData, without the two parties.
    payment_method text,
    payment_reason text,
    payment_reference_number text,
    merchant_name text,
    -- merchant.businessName.
    merchant_legal_name text,
    merchant_cnpj text,
    merchant_cnae text,
    merchant_category text,
    -- createdAt / updatedAt at Pluggy, not of this row.
    pluggy_created_at timestamp with time zone,
    pluggy_updated_at timestamp with time zone,
    CONSTRAINT pluggy_transactions_pkey PRIMARY KEY (transaction_id),
    CONSTRAINT pluggy_transactions_transaction_id_fkey FOREIGN KEY (transaction_id) REFERENCES public.connection_transactions(transaction_id) ON DELETE CASCADE,
    CONSTRAINT pluggy_transactions_transaction_id_short_id CHECK (public.is_short_id(transaction_id)),
    CONSTRAINT pluggy_transactions_budget_id_short_id CHECK (public.is_short_id(budget_id))
);
CREATE INDEX pluggy_transactions_budget_idx ON public.pluggy_transactions (budget_id);

-- creditCardMetadata; a row only when Pluggy sent the object.
CREATE TABLE public.pluggy_card_transactions (
    transaction_id text COLLATE "C" NOT NULL,
    budget_id text COLLATE "C" NOT NULL,
    -- Last 4 digits.
    card_number text,
    -- billId, Pluggy's own id.
    pluggy_bill_id text,
    bill_post_date date,
    -- 'YYYY-MM', the forecast bill's month.
    bill_forecast_date text,
    transaction_date_time timestamp with time zone,
    -- SINGLE / INSTALLMENT.
    payment_type text,
    payee_mcc integer,
    installment_number integer,
    total_installments integer,
    total_amount bigint,
    purchase_date date,
    other_credits_type text,
    other_credits_additional_info text,
    fee_type text,
    fee_type_additional_info text,
    CONSTRAINT pluggy_card_transactions_pkey PRIMARY KEY (transaction_id),
    CONSTRAINT pluggy_card_transactions_transaction_id_fkey FOREIGN KEY (transaction_id) REFERENCES public.pluggy_transactions(transaction_id) ON DELETE CASCADE,
    CONSTRAINT pluggy_card_transactions_transaction_id_short_id CHECK (public.is_short_id(transaction_id)),
    CONSTRAINT pluggy_card_transactions_budget_id_short_id CHECK (public.is_short_id(budget_id)),
    CONSTRAINT pluggy_card_transactions_card_number_check CHECK (card_number ~ '^[0-9]{4}$')
);
CREATE INDEX pluggy_card_transactions_budget_idx ON public.pluggy_card_transactions (budget_id);

-- ---- source layer: imported files --------------------------------------------

-- The file row a transaction came from (today transactions.metadata). The other party goes to transaction_other_parties.
CREATE TABLE public.statement_rows (
    transaction_id text COLLATE "C" NOT NULL,
    budget_id text COLLATE "C" NOT NULL,
    -- Which parser read it ('contabilizei', 'nubank-conta', 'itau-fatura-xls', 'csv', ...).
    source text,
    -- 1-based line (CSV/TXT) or sheet row (XLS).
    line_number integer,
    -- The whole original line as text; replaces the per-header `columns` map.
    original_line text,
    -- The description cell in full, line breaks included.
    description text,
    -- Nubank's own row id.
    external_id text,
    -- Itaú card bill: the card the row belongs to.
    card text,
    -- Contabilizei's `Lançamento` (PIX, Pagamento, ...).
    entry_type text,
    CONSTRAINT statement_rows_pkey PRIMARY KEY (transaction_id),
    CONSTRAINT statement_rows_transaction_id_fkey FOREIGN KEY (transaction_id) REFERENCES public.transactions(id) ON DELETE CASCADE,
    CONSTRAINT statement_rows_transaction_id_short_id CHECK (public.is_short_id(transaction_id)),
    CONSTRAINT statement_rows_budget_id_short_id CHECK (public.is_short_id(budget_id)),
    CONSTRAINT statement_rows_line_number_check CHECK (line_number > 0)
);
CREATE INDEX statement_rows_budget_idx ON public.statement_rows (budget_id);
