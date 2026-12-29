-- 0023 · What an app from before field rules calls a field rule (budget-xbap). Such an app shows a rule as an expression, and sends
-- the expression back to undo a removal. `rename_rule_conversions` already pairs the two; the pair now outlives the rule, so a
-- rule put back is exactly the one removed. It goes with its budget.
ALTER TABLE public.rename_rule_conversions DROP CONSTRAINT rename_rule_conversions_rule_id_fkey;
ALTER TABLE public.rename_rule_conversions ADD CONSTRAINT rename_rule_conversions_budget_id_fkey
  FOREIGN KEY (budget_id) REFERENCES public.budgets(id) ON DELETE CASCADE;
