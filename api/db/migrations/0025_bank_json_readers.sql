-- 0025 · Nothing reads the bank JSON any more but the old renaming expressions, their conversion and the backfill
-- (budget-m3bj). This adds what the readers needed and no column held, and fills the columns the sync now compares.

-- First the locks, in the order the sync takes them: this waits for a sync that is writing, and the next one waits for this.
-- Without them the two deadlock on the rows below. Reading goes on meanwhile.
LOCK TABLE public.connection_transactions IN EXCLUSIVE MODE;
LOCK TABLE public.pluggy_transactions IN SHARE ROW EXCLUSIVE MODE;

-- Both sides of paymentData as Pluggy labels them. The other party and own_* are decided from them once the holder of the
-- account is known, and until then (or when the two cannot be told apart) nothing else keeps them. A row per side that says
-- anything readable. `name` is as sent; the rest is in the stored form of 0014 / 0015.
CREATE TABLE public.pluggy_transaction_parties (
    transaction_id text COLLATE "C" NOT NULL,
    budget_id text COLLATE "C" NOT NULL,
    role text NOT NULL,
    name text,
    document text,
    document_type text,
    bank_code text,
    ispb text,
    branch text,
    account_number text,
    CONSTRAINT pluggy_transaction_parties_pkey PRIMARY KEY (transaction_id, role),
    CONSTRAINT pluggy_transaction_parties_transaction_id_fkey FOREIGN KEY (transaction_id) REFERENCES public.pluggy_transactions(transaction_id) ON DELETE CASCADE,
    CONSTRAINT pluggy_transaction_parties_transaction_id_short_id CHECK (public.is_short_id(transaction_id)),
    CONSTRAINT pluggy_transaction_parties_budget_id_short_id CHECK (public.is_short_id(budget_id)),
    CONSTRAINT pluggy_transaction_parties_role_check CHECK (role = ANY (ARRAY['payer'::text, 'receiver'::text])),
    CONSTRAINT pluggy_transaction_parties_document_type_check CHECK (((document IS NULL) = (document_type IS NULL)) AND (document_type = ANY (ARRAY['cpf'::text, 'cnpj'::text]))),
    CONSTRAINT pluggy_transaction_parties_document_check CHECK (document ~ '[0-9A-Z]' AND CASE document_type WHEN 'cpf' THEN document ~ '^[0-9*]{11}$' ELSE document ~ '^[0-9A-Z*]{12}[0-9*]{2}$' END),
    CONSTRAINT pluggy_transaction_parties_bank_code_check CHECK (bank_code ~ '^[0-9]{3}$'),
    CONSTRAINT pluggy_transaction_parties_ispb_check CHECK (ispb ~ '^[0-9]{8}$'),
    CONSTRAINT pluggy_transaction_parties_branch_check CHECK (branch ~ '^[0-9*]{4}$' AND branch ~ '[0-9]'),
    CONSTRAINT pluggy_transaction_parties_account_number_check CHECK (account_number ~ '^[0-9*]+(-[0-9XP*])?$' AND account_number ~ '[0-9XP]')
);
CREATE INDEX pluggy_transaction_parties_budget_idx ON public.pluggy_transaction_parties (budget_id);

-- The sync tells a person's edit from a change at the bank by these. A row without them, or with values older than the JSON
-- (written by a version that knew only the JSON), would look edited and be frozen, so no row may wait for the worker's
-- backfill. A row without the JSON (a local copy of production) keeps its columns.
UPDATE public.connection_transactions cs
   SET synced_date = n.date, synced_amount = n.amount, synced_memo = n.memo, synced_payee_name = n.payee
  FROM (SELECT transaction_id, (last_synced_payload->>'date')::date AS date,
               CASE WHEN jsonb_typeof(last_synced_payload->'amount') = 'number' THEN (last_synced_payload->>'amount')::numeric::bigint END AS amount,
               last_synced_payload->>'memo' AS memo, last_synced_payload->>'payee' AS payee
          FROM public.connection_transactions
         WHERE CASE WHEN pg_input_is_valid(last_synced_payload->>'date', 'date') THEN true ELSE false END) n
 WHERE n.transaction_id = cs.transaction_id
   AND (cs.synced_date, cs.synced_amount, cs.synced_memo, cs.synced_payee_name) IS DISTINCT FROM (n.date, n.amount, n.memo, n.payee);
UPDATE public.connection_transactions
   SET synced_payee_name = last_synced_payload->>'payee'
 WHERE synced_payee_name IS NULL AND last_synced_payload->>'payee' IS NOT NULL;
-- Trimmed as the adapters trim it (jsTrim in api/src/budget/store/bank-fields.ts).
UPDATE public.connection_transactions cs
   SET bank_text = n.text
  FROM (SELECT transaction_id, NULLIF(regexp_replace(raw_payload->>'description', '^[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+|[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+$', '', 'g'), '') AS text
          FROM public.connection_transactions
         WHERE jsonb_typeof(raw_payload->'description') = 'string') n
 WHERE n.transaction_id = cs.transaction_id AND n.text IS NOT NULL AND cs.bank_text IS DISTINCT FROM n.text;

-- connection_transactions_transfer_evidence_idx has no reader any more. It goes with raw_payload (budget-wsl8): dropping it here
-- would stop every reader until a running sync ends.
