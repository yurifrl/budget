-- 0008 · Transfer candidate prefilter index.
-- The transfer candidate prefilter only needs strong bank evidence rows
-- (the matcher's STRONG_CATEGORY / STRONG_OPERATIONS rule) to decide which
-- rows can affect the plan. Keep that lookup off the full sync shadow scan.
CREATE INDEX connection_transactions_transfer_evidence_idx
    ON public.connection_transactions (budget_id, transaction_id)
    WHERE (coalesce(raw_payload->>'category', '') ~* '(same person transfer|credit card payment)'
           OR upper(coalesce(raw_payload->>'operationType', '')) LIKE '%PAGAMENTO_FATURA%');
