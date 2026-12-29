-- 0024 · Which expressions decide (budget-xbap). While the bank's JSON is stored, a field rule converted from an expression, or
-- written as one, is judged by it. A rule that never was an expression is only shown as one to an app from before field rules:
-- when such a rule is removed, the text it was shown as is kept for an undo, and the rule put back must not be judged by it.
ALTER TABLE public.rename_rule_conversions ADD COLUMN shown_only boolean DEFAULT false NOT NULL;
-- An expression over `.bank_data` is a spelling of the fields; no bank sends such an object.
UPDATE public.rename_rule_conversions SET shown_only = true WHERE old_condition LIKE '%.bank\_data.%' AND new_condition IS NOT NULL;
