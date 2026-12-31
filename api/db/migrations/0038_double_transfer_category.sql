-- 0038 · Double transfers (budget-cxvi): "Keep the bank transfer" gives a bank row the category of the row entered by hand, where it
-- has none. These name the bank rows that got one, from the money-out and from the money-in row, so undo takes it off again and
-- never one the bank row had before. The category itself is on the deleted row, which follows when its category is moved.
ALTER TABLE public.duplicate_steps
    ADD COLUMN out_category_to text COLLATE "C",
    ADD COLUMN in_category_to text COLLATE "C",
    ADD CONSTRAINT duplicate_steps_out_category_to_fkey FOREIGN KEY (out_category_to) REFERENCES public.transactions(id) ON DELETE SET NULL,
    ADD CONSTRAINT duplicate_steps_in_category_to_fkey FOREIGN KEY (in_category_to) REFERENCES public.transactions(id) ON DELETE SET NULL,
    ADD CONSTRAINT duplicate_steps_out_category_to_short_id CHECK (public.is_short_id(out_category_to)),
    ADD CONSTRAINT duplicate_steps_in_category_to_short_id CHECK (public.is_short_id(in_category_to));
