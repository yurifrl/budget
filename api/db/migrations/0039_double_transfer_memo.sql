-- 0039 · Double transfers (budget-j6tg): "Keep the bank transfer" also copies the memo and the flag of each row entered by hand to the
-- bank row of the same side, where that has none. `written_memo` and the flag columns (0037) hold what it wrote on the money-out row
-- (`bank_transaction_id`); these hold the same for the money-in row, which no column named. Null: nothing was written.
ALTER TABLE public.duplicate_steps
    ADD COLUMN bank_in_transaction_id text COLLATE "C",
    ADD COLUMN written_in_memo text,
    ADD COLUMN written_in_flag_color text,
    ADD COLUMN written_in_flag_name text,
    ADD CONSTRAINT duplicate_steps_bank_in_transaction_id_fkey FOREIGN KEY (bank_in_transaction_id) REFERENCES public.transactions(id) ON DELETE SET NULL,
    ADD CONSTRAINT duplicate_steps_bank_in_transaction_id_short_id CHECK (public.is_short_id(bank_in_transaction_id));
