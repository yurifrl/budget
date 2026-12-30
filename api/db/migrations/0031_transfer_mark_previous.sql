-- 0031 · The mark a row had when it was marked "not a transfer" (budget-4ied): {"state", "released"}. Taking that back restores it,
-- so a pair the person had undone is still theirs and no sync links it again. Null: the row had none (or was marked before this).
ALTER TABLE public.transfer_marks ADD COLUMN previous jsonb;
