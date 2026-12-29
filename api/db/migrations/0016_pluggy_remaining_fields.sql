-- 0016 · The rest of Pluggy's transaction object (budget-x3nm): documented fields 0014 left without a column, so nothing a
-- bank sends is lost when connection_transactions.raw_payload is dropped. Text as sent; amounts in milliunits. The two
-- parties, and every other key, are mapped in api/src/connections/adapters/pluggy/columns.ts.
ALTER TABLE public.pluggy_transactions
    -- providerId: the institution's own id of the transaction (not one of this app's ids, no foreign key).
    ADD COLUMN provider_transaction_ref text,
    -- paymentData.receiverReferenceId / authenticationCode.
    ADD COLUMN payment_receiver_reference text,
    ADD COLUMN payment_authentication_code text,
    -- paymentData.boletoMetadata.
    ADD COLUMN boleto_digitable_line text,
    ADD COLUMN boleto_barcode text,
    ADD COLUMN boleto_base_amount bigint,
    ADD COLUMN boleto_penalty_amount bigint,
    ADD COLUMN boleto_interest_amount bigint,
    ADD COLUMN boleto_discount_amount bigint;
