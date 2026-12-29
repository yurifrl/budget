-- 0022 · Field rules (budget-xbap): a renaming rule that names typed fields of the bank data instead of a jq path into the
-- JSON (`metadata`). Its condition is the canonical JSON text of shared/src/domain/field-rule.ts. Stored `metadata` rules are
-- converted by api/src/budget/domain/rule-conversion.ts, not here: a rule converts only when the rows it holds for prove it.
ALTER TABLE public.payee_renaming_rules DROP CONSTRAINT payee_renaming_rules_match_type_check;
ALTER TABLE public.payee_renaming_rules ADD CONSTRAINT payee_renaming_rules_match_type_check
  CHECK ((match_type = ANY (ARRAY['is'::text, 'contains'::text, 'starts_with'::text, 'ends_with'::text, 'field'::text, 'metadata'::text])));

-- What became of each `metadata` rule. A rule still `metadata` with a row here was looked at and could not be converted: it is
-- kept as it was, still works on the JSON, and is listed for its owner with `reason`. Without a row here it has not been looked at.
CREATE TABLE public.rename_rule_conversions (
    rule_id text COLLATE "C" NOT NULL,
    budget_id text COLLATE "C" NOT NULL,
    old_condition text NOT NULL,
    -- The field rule it became; NULL when it was not converted.
    new_condition text,
    -- Why it was not converted (`conversionReasons` in shared/src/domain/metadata-rule-conversion.ts); NULL when it was.
    reason text,
    -- Stored rows the old expression held for, and the rows its closest field rule holds for.
    rows_before integer NOT NULL,
    rows_after integer,
    decided_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT rename_rule_conversions_pkey PRIMARY KEY (rule_id),
    CONSTRAINT rename_rule_conversions_rule_id_fkey FOREIGN KEY (rule_id) REFERENCES public.payee_renaming_rules(id) ON DELETE CASCADE,
    CONSTRAINT rename_rule_conversions_rule_id_short_id CHECK (public.is_short_id(rule_id)),
    CONSTRAINT rename_rule_conversions_budget_id_short_id CHECK (public.is_short_id(budget_id)),
    CONSTRAINT rename_rule_conversions_outcome_check CHECK ((new_condition IS NULL) <> (reason IS NULL))
);
CREATE INDEX rename_rule_conversions_budget_idx ON public.rename_rule_conversions (budget_id);
