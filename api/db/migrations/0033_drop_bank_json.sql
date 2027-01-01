-- 0033 · The bank JSON goes (budget-wsl8). Every value the app uses of it has a typed column (0014 to 0029), and the release
-- before this one already neither reads nor writes it.

-- That release still runs while this one starts, and a write or a sync takes its locks one table after the other. Waiting for a
-- table while another one is held here can be a deadlock, and Postgres may cancel the write. So this waits only while it holds
-- nothing: a moment for the busiest table, then the others at once or not at all. Otherwise it lets go and tries again. All before it
-- reads anything. budgets is one of them because of the foreign key of rename_rule_shadow.
DO $$
DECLARE
  give_up_at timestamptz := clock_timestamp() + interval '30 seconds';
BEGIN
  LOOP
    BEGIN
      -- Whoever comes after this waits behind it: less than the 300 ms a person's write has (person-write.ts).
      PERFORM set_config('lock_timeout', '200ms', true);
      LOCK TABLE public.transactions IN ACCESS EXCLUSIVE MODE;
      LOCK TABLE public.connection_transactions, public.budgets, public.rename_rule_shadow IN ACCESS EXCLUSIVE MODE NOWAIT;
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      -- What it got before the refusal is free again here.
      IF clock_timestamp() > give_up_at THEN
        RAISE EXCEPTION 'a sync or another write held the tables for 30 seconds. Nothing changed; the next start tries again';
      END IF;
    END;
    -- Long enough for what waited to get ahead: a sync held up over and over makes a file import give up (409).
    PERFORM pg_sleep(0.5 + random() * 0.5);
  END LOOP;
END $$;

-- Every reason not to drop, looked for at once. It only reads: the same lines run on production before the release.
-- checks:begin
DO $$
DECLARE
  problems text[] := '{}';
  found text;
  n_values bigint;
  -- Where each key of the JSON is kept. The cells of a file's row (metadata.columns) are in its original_line.
  homes constant jsonb := '{
    "raw_payload": {
      "id": "connection_transactions.external_transaction_id", "amount": "connection_transactions.synced_amount",
      "description": "connection_transactions.bank_text", "accountId": "pluggy_transactions.pluggy_account_id",
      "date": "pluggy_transactions.bank_time", "order": "pluggy_transactions.day_order", "type": "pluggy_transactions.type",
      "status": "pluggy_transactions.status", "descriptionRaw": "pluggy_transactions.description_raw",
      "category": "pluggy_transactions.category", "categoryId": "pluggy_transactions.pluggy_category_id",
      "operationType": "pluggy_transactions.operation_type",
      "operationTypeAdditionalInfo": "pluggy_transactions.operation_type_additional_info",
      "providerCode": "pluggy_transactions.provider_code", "providerId": "pluggy_transactions.provider_transaction_ref",
      "currencyCode": "pluggy_transactions.currency_code", "amountInAccountCurrency": "pluggy_transactions.amount_in_account_currency",
      "balance": "pluggy_transactions.balance", "createdAt": "pluggy_transactions.pluggy_created_at",
      "updatedAt": "pluggy_transactions.pluggy_updated_at",
      "merchant": {
        "name": "pluggy_transactions.merchant_name", "businessName": "pluggy_transactions.merchant_legal_name",
        "cnpj": "pluggy_transactions.merchant_cnpj", "cnae": "pluggy_transactions.merchant_cnae",
        "category": "pluggy_transactions.merchant_category"
      },
      "paymentData": {
        "paymentMethod": "pluggy_transactions.payment_method", "reason": "pluggy_transactions.payment_reason",
        "referenceNumber": "pluggy_transactions.payment_reference_number",
        "receiverReferenceId": "pluggy_transactions.payment_receiver_reference",
        "authenticationCode": "pluggy_transactions.payment_authentication_code",
        "boletoMetadata": {
          "digitableLine": "pluggy_transactions.boleto_digitable_line", "barcode": "pluggy_transactions.boleto_barcode",
          "baseAmount": "pluggy_transactions.boleto_base_amount", "penaltyAmount": "pluggy_transactions.boleto_penalty_amount",
          "interestAmount": "pluggy_transactions.boleto_interest_amount",
          "discountAmount": "pluggy_transactions.boleto_discount_amount"
        },
        "payer": {
          "name": "payer.name",
          "documentNumber": {
            "value": "payer.sent_document", "type": "payer.document_type"
          },
          "routingNumber": "payer.sent_bank_code", "routingNumberISPB": "payer.sent_ispb", "branchNumber": "payer.sent_branch",
          "accountNumber": "payer.sent_account_number"
        },
        "receiver": {
          "name": "receiver.name",
          "documentNumber": {
            "value": "receiver.sent_document", "type": "receiver.document_type"
          },
          "routingNumber": "receiver.sent_bank_code", "routingNumberISPB": "receiver.sent_ispb",
          "branchNumber": "receiver.sent_branch", "accountNumber": "receiver.sent_account_number"
        }
      },
      "creditCardMetadata": {
        "cardNumber": "pluggy_card_transactions.card_number", "billId": "pluggy_card_transactions.pluggy_bill_id",
        "billPostDate": "pluggy_card_transactions.bill_post_date", "billForecastDate": "pluggy_card_transactions.bill_forecast_date",
        "transactionDateTime": "pluggy_card_transactions.transaction_date_time",
        "paymentType": "pluggy_card_transactions.payment_type", "payeeMCC": "pluggy_card_transactions.payee_mcc",
        "installmentNumber": "pluggy_card_transactions.installment_number",
        "instalmentNumber": "pluggy_card_transactions.installment_number",
        "totalInstallments": "pluggy_card_transactions.total_installments",
        "totalInstalments": "pluggy_card_transactions.total_installments", "totalAmount": "pluggy_card_transactions.total_amount",
        "purchaseDate": "pluggy_card_transactions.purchase_date", "otherCreditsType": "pluggy_card_transactions.other_credits_type",
        "otherCreditsAdditionalInfo": "pluggy_card_transactions.other_credits_additional_info",
        "feeType": "pluggy_card_transactions.fee_type", "feeTypeAdditionalInfo": "pluggy_card_transactions.fee_type_additional_info"
      }
    },
    "last_synced_payload": {
      "date": "connection_transactions.synced_date", "amount": "connection_transactions.synced_amount",
      "memo": "connection_transactions.synced_memo", "payee": "connection_transactions.synced_payee_name"
    },
    "metadata": {
      "source": "statement_rows.source", "line": "statement_rows.line_number", "description": "statement_rows.description",
      "id": "statement_rows.external_id", "card": "statement_rows.card", "type": "statement_rows.entry_type",
      "counterparty": {
        "name": "statement_rows.counterparty_name", "document": "statement_rows.counterparty_document",
        "agency": "statement_rows.counterparty_agency", "account": "statement_rows.counterparty_account"
      }
    }
  }';
BEGIN
  -- Compiling the long query below takes longer than running it, and it should not go through files.
  PERFORM set_config('jit', 'off', true), set_config('work_mem', '64MB', true);
  -- It needs no temporary file. A role that may set this limit (the app's may not) also fails before one fills the disk.
  BEGIN
    PERFORM set_config('temp_file_limit', '100MB', true);
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;

  -- A version from before the JSON was given up still writes these columns and fails without them. Its sessions have no name; a
  -- version without the JSON names them (core/db.ts). One that has no connection open right now is not seen.
  IF EXISTS (SELECT 1 FROM public.connection_transactions WHERE raw_payload <> '{}') THEN
    SELECT count(*)::text INTO found
      FROM pg_stat_activity
     WHERE datname = current_database() AND pid <> pg_backend_pid()
       AND backend_type = 'client backend' AND COALESCE(application_name, '') = ''
    HAVING count(*) > 0;
    IF found IS NOT NULL THEN
      problems := problems || format('%s sessions of an api or worker that is too old are still connected: roll out the release before this one completely first', found);
    END IF;
  END IF;

  -- A database whose older rows were never filled from the JSON.
  SELECT string_agg(DISTINCT t.budget_id, ', ') INTO found
    FROM public.transactions t
    LEFT JOIN public.connection_transactions cs ON cs.transaction_id = t.id
   WHERE t.import_id IS NOT NULL
     AND t.created_at < (SELECT applied_at FROM public.schema_migrations WHERE filename = '0029_sent_counterparty.sql')
     AND (COALESCE(t.metadata, '{}') <> '{}' OR COALESCE(cs.raw_payload, '{}') <> '{}')
     AND NOT EXISTS (SELECT 1 FROM public.one_time_jobs j
                      WHERE j.name IN ('bank-identity-backfill-all-3', 'bank-identity-backfill-all-3:' || t.budget_id));
  IF found IS NOT NULL THEN
    problems := problems || format('the bank JSON may still be the only copy of what the bank sent for budgets %s. Run the worker of the last release before budget-wsl8 on this database until its log says "one-time full bank identity backfill", then this one. In a local copy of production, delete these budgets instead, start this release and import them again', found);
  END IF;

  -- Whatever is on record: every filled value of the JSON needs its column filled, and a key without a column stops it too. Only
  -- whether it is there, which is quick (readers wait meanwhile); that it is equal was compared before.
  -- NOT MATERIALIZED: each row is judged and let go. Kept, every value would carry its whole row into a temporary file.
  WITH doc AS NOT MATERIALIZED (
    SELECT cs.transaction_id AS id, d.doc, d.value, d.home,
           jsonb_build_object('connection_transactions', jsonb_build_object('external_transaction_id', cs.external_transaction_id, 'bank_text', cs.bank_text,
                                'synced_date', cs.synced_date, 'synced_amount', cs.synced_amount, 'synced_memo', cs.synced_memo, 'synced_payee_name', cs.synced_payee_name),
                              'pluggy_transactions', to_jsonb(p), 'pluggy_card_transactions', to_jsonb(c), 'payer', to_jsonb(a), 'receiver', to_jsonb(b)) AS kept
      FROM public.connection_transactions cs
      LEFT JOIN public.pluggy_transactions p ON p.transaction_id = cs.transaction_id
      LEFT JOIN public.pluggy_card_transactions c ON c.transaction_id = cs.transaction_id
      LEFT JOIN public.pluggy_transaction_parties a ON a.transaction_id = cs.transaction_id AND a.role = 'payer'
      LEFT JOIN public.pluggy_transaction_parties b ON b.transaction_id = cs.transaction_id AND b.role = 'receiver'
     CROSS JOIN LATERAL (VALUES
       -- The columns are Pluggy's: an object of another provider has none.
       (CASE cs.provider WHEN 'pluggy' THEN 'raw_payload' ELSE '(provider is not pluggy) raw_payload' END, cs.raw_payload, CASE cs.provider WHEN 'pluggy' THEN homes -> 'raw_payload' END),
       ('last_synced_payload', cs.last_synced_payload, homes -> 'last_synced_payload')
     ) d(doc, value, home)
     WHERE d.value IS NOT NULL
    UNION ALL
    SELECT t.id, 'metadata', t.metadata, homes -> 'metadata', jsonb_build_object('statement_rows', to_jsonb(f))
      FROM public.transactions t
      LEFT JOIN public.statement_rows f ON f.transaction_id = t.id
     WHERE t.metadata IS NOT NULL
  ), leaf AS NOT MATERIALIZED (
    -- Down to the level of paymentData.payer.documentNumber.value. A list, or what is deeper, has no column: it is judged whole.
    SELECT doc.id, doc.doc, doc.kept, ARRAY[k1, k2, k3, k4] AS keys, COALESCE(v4, v3, v2, v1, doc.value) AS value,
           CASE WHEN k4 IS NOT NULL THEN doc.home -> k1 -> k2 -> k3 -> k4 WHEN k3 IS NOT NULL THEN doc.home -> k1 -> k2 -> k3
                WHEN k2 IS NOT NULL THEN doc.home -> k1 -> k2 ELSE doc.home -> k1 END AS home
      FROM doc
      LEFT JOIN LATERAL jsonb_each(CASE jsonb_typeof(doc.value) WHEN 'object' THEN doc.value END) l1(k1, v1) ON true
      LEFT JOIN LATERAL jsonb_each(CASE jsonb_typeof(v1) WHEN 'object' THEN v1 END) l2(k2, v2) ON true
      LEFT JOIN LATERAL jsonb_each(CASE jsonb_typeof(v2) WHEN 'object' THEN v2 END) l3(k3, v3) ON true
      LEFT JOIN LATERAL jsonb_each(CASE jsonb_typeof(v3) WHEN 'object' THEN v3 END) l4(k4, v4) ON true
  ), judged AS (
    SELECT id, is_kept, CASE
             -- null, {}, [] and text that the adapters see as blank (0025) hold nothing, however deep.
             WHEN is_kept OR NOT jsonb_path_exists(value, 'strict $.** ? (@.type() == "number" || @.type() == "boolean" || (@.type() == "string" && @ like_regex "[^\t\n\u000b\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]"))') THEN NULL
             WHEN doc = 'metadata' AND keys[1] = 'columns' AND keys[2] IS NOT NULL AND keys[3] IS NULL AND NOT is_nested THEN
               -- Between separators or quotes, or as "header: cell". Looser than a parser: two equal cells may find the same place, and a
               -- piece of a quoted cell or two cells in a row also count. The comparison run before the release is exact.
               CASE WHEN NOT EXISTS (
                 SELECT 1
                   FROM (SELECT E'\n' || (kept #>> '{statement_rows,original_line}') || E'\n', value #>> '{}') l(row_line, cell)
                  CROSS JOIN regexp_split_to_table(E'\n ; , | " \t', ' ') s1(sep)
                  CROSS JOIN regexp_split_to_table(E'\n ; , | " \t', ' ') s2(sep)
                  WHERE strpos(l.row_line, s1.sep || l.cell || s2.sep) > 0
                     OR strpos(l.row_line, s1.sep || replace(l.cell, '"', '""') || s2.sep) > 0
                     OR strpos(l.row_line, E'\n' || keys[2] || ': ' || l.cell || E'\n') > 0
               ) THEN 'metadata.columns but no such cell in statement_rows.original_line' END
             ELSE doc
                  -- A key of an object nobody modelled can be data itself.
                  || (SELECT COALESCE(string_agg(CASE WHEN key ~ '^[A-Za-z][A-Za-z_]{0,39}$' THEN '.' || key ELSE '.<key not shown>' END, '' ORDER BY at), '')
                        FROM unnest(keys) WITH ORDINALITY k(key, at) WHERE key IS NOT NULL)
                  || CASE jsonb_typeof(value) WHEN 'array' THEN '[]' WHEN 'object' THEN '.<more>' ELSE '' END
                  || CASE jsonb_typeof(home) WHEN 'string' THEN ' but no ' || (home #>> '{}') ELSE ' but no column for it' END
           END AS lost
      FROM leaf
     CROSS JOIN LATERAL (SELECT jsonb_typeof(value) IN ('object', 'array')) n(is_nested)
     CROSS JOIN LATERAL (SELECT NOT is_nested AND COALESCE(kept #>> string_to_array(home #>> '{}', '.'), '') <> '' OFFSET 0) k(is_kept)
  ), rows_of AS (
    SELECT lost, id, count(*) FILTER (WHERE is_kept) AS n FROM judged GROUP BY lost, id
  ), kinds AS (
    SELECT lost, sum(n) AS n_kept, format('%s rows with %s (%s)', count(*), lost, array_to_string((array_agg(id ORDER BY id))[1:5], ' ')) AS line FROM rows_of GROUP BY lost
  )
  SELECT string_agg(line, '; ' ORDER BY lost) FILTER (WHERE lost IS NOT NULL), sum(n_kept)
    INTO found, n_values
    FROM kinds;
  IF found IS NOT NULL THEN
    problems := problems || format('dropping the bank JSON would lose values: %s', found);
  END IF;

  IF problems <> '{}' THEN
    RAISE EXCEPTION '%. Nothing changed; the release before runs on this database as it is', array_to_string(problems, '. ');
  END IF;
  RAISE NOTICE 'bank JSON: % values, each has its column', n_values;
END $$;
-- checks:end

-- connection_transactions_transfer_evidence_idx (0008) reads raw_payload and goes with it.
ALTER TABLE public.connection_transactions DROP COLUMN raw_payload, DROP COLUMN last_synced_payload;
ALTER TABLE public.transactions DROP COLUMN metadata;

-- How often an expression and the fields it became agreed (0027, 0030). The expressions are gone.
DROP TABLE public.rename_rule_shadow;
