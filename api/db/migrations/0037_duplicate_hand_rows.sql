-- 0037 · Possible duplicates entered by hand (budget-ylp1, budget-cxvi).
-- "Keep the bank row" copies the memo and the flag a person typed on the row it deletes to the bank row, where that has none.
-- These hold what it wrote, so undo takes back exactly that and nothing the person changed since. Null: nothing was written.
ALTER TABLE public.duplicate_steps
    ADD COLUMN written_memo text,
    ADD COLUMN written_flag_color text,
    ADD COLUMN written_flag_name text;

-- `keep_pair`: the two rows of a transfer entered by hand are deleted, next to the same transfer from the bank. The three ids are
-- the money-out row entered by hand (`reconciliation_id`), its money-in row (`other_transaction_id`) and the bank's money-out row.
ALTER TABLE public.duplicate_steps DROP CONSTRAINT duplicate_steps_kind_check;
ALTER TABLE public.duplicate_steps
    ADD CONSTRAINT duplicate_steps_kind_check CHECK (kind = ANY (ARRAY['keep'::text, 'dismiss'::text, 'keep_pair'::text]));
