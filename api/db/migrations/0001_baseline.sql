-- 0001 · Baseline: the whole schema of a fresh database.
--
-- Every entity id is a short id: 11 characters of base64url ([A-Za-z0-9_-]),
-- 64 random bits from pgcrypto, shaped like a YouTube video id (dQw4w9WgXcQ).
-- Id columns are `text COLLATE "C"` (byte order: the same sort everywhere,
-- matching a JavaScript sort) with `gen_short_id()` as the default of every
-- primary key and an `is_short_id()` CHECK on every column that holds an id. (Not a
-- domain: Postgres reads a domain as its base type in comparisons but not as
-- an INSERT target, so one parameter used both ways fails to plan.) App code
-- that needs an id before the insert uses the same recipe (shared/src/id.ts).
--
-- Later schema changes are new files (0002_*.sql, ...), applied in filename
-- order by api/src/core/migrate.ts and recorded in schema_migrations.

CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA public;
CREATE SCHEMA IF NOT EXISTS jobs;

-- ---- ids ---------------------------------------------------------------------
CREATE FUNCTION public.is_short_id(value text) RETURNS boolean
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    AS $$ select value ~ '^[A-Za-z0-9_-]{11}$' $$;

-- 8 random bytes in base64 are 11 characters and one '=' of padding; the
-- url-safe alphabet swaps '+' and '/' for '-' and '_'.
CREATE FUNCTION public.gen_short_id() RETURNS text
    LANGUAGE sql VOLATILE PARALLEL SAFE
    AS $$ select translate(rtrim(encode(public.gen_random_bytes(8), 'base64'), '='), '+/', '-_') $$;

-- ---- enums ------------------------------------------------------------------
CREATE TYPE public.account_group AS ENUM (
    'CASH',
    'CREDIT',
    'CLOSED'
);

CREATE TYPE public.cleared_status AS ENUM (
    'cleared',
    'uncleared',
    'reconciled'
);

-- ---- trigger functions ------------------------------------------------------
-- Every write to a budget's rows bumps budgets.revision once per transaction
-- (a transaction-local flag per budget), so clients refetch only when it moved.
CREATE FUNCTION public.budget_revision_bump() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
declare
  bid text := case when tg_op = 'DELETE' then old.budget_id else new.budget_id end;
  flag text := 'budget.rev_' || md5(bid);
begin
  if coalesce(current_setting(flag, true), '') = '' then
    perform set_config(flag, '1', true);
    update public.budgets set revision = revision + 1 where id = bid;
  end if;
  -- A budget_id change (never done today) dirties the old budget too.
  if tg_op = 'UPDATE' and old.budget_id is distinct from new.budget_id then
    flag := 'budget.rev_' || md5(old.budget_id);
    if coalesce(current_setting(flag, true), '') = '' then
      perform set_config(flag, '1', true);
      update public.budgets set revision = revision + 1 where id = old.budget_id;
    end if;
  end if;
  return null;
end $$;

CREATE TABLE public.app_settings (
    key text NOT NULL,
    value jsonb NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT app_settings_pkey PRIMARY KEY (key)
);

CREATE TABLE public.auth_login_throttle (
    email text NOT NULL,
    failures integer DEFAULT 0 NOT NULL,
    locked_until timestamp with time zone,
    last_failure_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT auth_login_throttle_pkey PRIMARY KEY (email)
);
CREATE INDEX auth_login_throttle_last_failure_idx ON public.auth_login_throttle (last_failure_at);

CREATE TABLE public.connection_events (
    event_id text NOT NULL,
    provider text NOT NULL,
    external_item_id text,
    payload jsonb DEFAULT '{}'::jsonb NOT NULL,
    received_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT connection_events_pkey PRIMARY KEY (event_id)
);
CREATE INDEX connection_events_item_idx ON public.connection_events (external_item_id);
CREATE INDEX connection_events_received_idx ON public.connection_events (received_at);

CREATE TABLE public.oauth_clients (
    client_id text NOT NULL,
    client_name text NOT NULL,
    redirect_uris text[] NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT oauth_clients_pkey PRIMARY KEY (client_id),
    CONSTRAINT oauth_clients_redirect_uris_check CHECK (((cardinality(redirect_uris) >= 1) AND (cardinality(redirect_uris) <= 5)))
);
CREATE INDEX oauth_clients_created_at_idx ON public.oauth_clients (created_at);

CREATE TABLE public.users (
    id text COLLATE "C" DEFAULT public.gen_short_id() NOT NULL,
    google_sub text,
    email text,
    name text,
    role text DEFAULT 'user'::text NOT NULL,
    status text DEFAULT 'active'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    last_seen_at timestamp with time zone DEFAULT now() NOT NULL,
    avatar_seed text,
    avatar_version integer DEFAULT 0 NOT NULL,
    signed_in_at timestamp with time zone,
    CONSTRAINT users_pkey PRIMARY KEY (id),
    CONSTRAINT users_email_key UNIQUE (email),
    CONSTRAINT users_google_sub_key UNIQUE (google_sub),
    CONSTRAINT users_email_valid CHECK (((email IS NULL) OR ((email <> ''::text) AND (email = lower(TRIM(BOTH FROM email)))))),
    CONSTRAINT users_placeholder_named CHECK (((email IS NOT NULL) OR ((name IS NOT NULL) AND (TRIM(BOTH FROM name) <> ''::text)))),
    CONSTRAINT users_role_check CHECK ((role = ANY (ARRAY['admin'::text, 'user'::text]))),
    CONSTRAINT users_status_check CHECK ((status = ANY (ARRAY['active'::text, 'disabled'::text]))),
    CONSTRAINT users_id_short_id CHECK (public.is_short_id(id))
);
CREATE INDEX users_placeholder_idx ON public.users (id) WHERE (email IS NULL);

CREATE TABLE jobs.job_runs (
    id text COLLATE "C" DEFAULT public.gen_short_id() NOT NULL,
    job_type text NOT NULL,
    subject_key text NOT NULL,
    tenant_id text COLLATE "C",
    instance_id text NOT NULL,
    status text DEFAULT 'queued'::text NOT NULL,
    input jsonb DEFAULT '{}'::jsonb NOT NULL,
    result jsonb,
    error_message text,
    user_message text,
    attempts integer DEFAULT 0 NOT NULL,
    temporal_workflow_id text,
    temporal_run_id text,
    retry_of text COLLATE "C",
    requested_by text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    started_at timestamp with time zone,
    finished_at timestamp with time zone,
    CONSTRAINT job_runs_pkey PRIMARY KEY (id),
    CONSTRAINT job_runs_retry_of_fkey FOREIGN KEY (retry_of) REFERENCES jobs.job_runs(id) ON DELETE SET NULL,
    CONSTRAINT job_runs_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.users(id) ON DELETE SET NULL,
    CONSTRAINT job_runs_status_check CHECK ((status = ANY (ARRAY['queued'::text, 'running'::text, 'succeeded'::text, 'failed'::text, 'cancelled'::text]))),
    CONSTRAINT job_runs_id_short_id CHECK (public.is_short_id(id)),
    CONSTRAINT job_runs_tenant_id_short_id CHECK (public.is_short_id(tenant_id)),
    CONSTRAINT job_runs_retry_of_short_id CHECK (public.is_short_id(retry_of))
);
CREATE UNIQUE INDEX job_runs_active_unique ON jobs.job_runs (job_type, subject_key) WHERE (status = ANY (ARRAY['queued'::text, 'running'::text]));
CREATE INDEX job_runs_instance_created_idx ON jobs.job_runs (instance_id, created_at DESC);
CREATE INDEX job_runs_status_created_idx ON jobs.job_runs (status, created_at);
CREATE INDEX job_runs_tenant_idx ON jobs.job_runs (tenant_id) WHERE (tenant_id IS NOT NULL);

CREATE TABLE public.budgets (
    id text COLLATE "C" DEFAULT public.gen_short_id() NOT NULL,
    name text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    date_format jsonb,
    currency_format jsonb,
    last_modified_on timestamp with time zone DEFAULT now() NOT NULL,
    owner_user_id text COLLATE "C" NOT NULL,
    archived_at timestamp with time zone,
    revision bigint DEFAULT 0 NOT NULL,
    CONSTRAINT budgets_pkey PRIMARY KEY (id),
    CONSTRAINT budgets_owner_user_id_fkey FOREIGN KEY (owner_user_id) REFERENCES public.users(id) ON DELETE RESTRICT,
    CONSTRAINT budgets_id_short_id CHECK (public.is_short_id(id)),
    CONSTRAINT budgets_owner_user_id_short_id CHECK (public.is_short_id(owner_user_id))
);
CREATE INDEX budgets_owner_user_idx ON public.budgets (owner_user_id);

CREATE TABLE public.categorize_run_progress (
    run_id text COLLATE "C" NOT NULL,
    budget_id text COLLATE "C" NOT NULL,
    done integer DEFAULT 0 NOT NULL,
    total integer DEFAULT 0 NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    failures integer DEFAULT 0 NOT NULL,
    failure text,
    CONSTRAINT categorize_run_progress_pkey PRIMARY KEY (run_id),
    CONSTRAINT categorize_run_progress_budget_id_fkey FOREIGN KEY (budget_id) REFERENCES public.budgets(id) ON DELETE CASCADE,
    CONSTRAINT categorize_run_progress_run_id_fkey FOREIGN KEY (run_id) REFERENCES jobs.job_runs(id) ON DELETE CASCADE,
    CONSTRAINT categorize_run_progress_done_check CHECK ((done >= 0)),
    CONSTRAINT categorize_run_progress_failures_check CHECK ((failures >= 0)),
    CONSTRAINT categorize_run_progress_total_check CHECK ((total >= 0)),
    CONSTRAINT categorize_run_progress_run_id_short_id CHECK (public.is_short_id(run_id)),
    CONSTRAINT categorize_run_progress_budget_id_short_id CHECK (public.is_short_id(budget_id))
);
CREATE INDEX categorize_run_progress_budget_idx ON public.categorize_run_progress (budget_id);

CREATE TABLE public.categorize_settings (
    budget_id text COLLATE "C" NOT NULL,
    confidence_threshold real DEFAULT 0.8 NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT categorize_settings_pkey PRIMARY KEY (budget_id),
    CONSTRAINT categorize_settings_budget_id_fkey FOREIGN KEY (budget_id) REFERENCES public.budgets(id) ON DELETE CASCADE,
    CONSTRAINT categorize_settings_confidence_threshold_check CHECK (((confidence_threshold >= (0)::double precision) AND (confidence_threshold <= (1)::double precision))),
    CONSTRAINT categorize_settings_budget_id_short_id CHECK (public.is_short_id(budget_id))
);

CREATE TABLE public.connection_credentials (
    user_id text COLLATE "C" NOT NULL,
    provider text NOT NULL,
    client_id text NOT NULL,
    secret_ciphertext bytea NOT NULL,
    secret_nonce bytea NOT NULL,
    key_version integer NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT connection_credentials_pkey PRIMARY KEY (user_id, provider),
    CONSTRAINT connection_credentials_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE,
    CONSTRAINT connection_credentials_user_id_short_id CHECK (public.is_short_id(user_id))
);

CREATE TABLE public.connections (
    id text COLLATE "C" DEFAULT public.gen_short_id() NOT NULL,
    user_id text COLLATE "C" NOT NULL,
    provider text NOT NULL,
    external_id text NOT NULL,
    client_user_id text,
    status text NOT NULL,
    environment text,
    institution text,
    last_synced_at timestamp with time zone,
    next_poll_at timestamp with time zone,
    poll_failures integer DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    sync_window_days integer,
    status_message text,
    key_source text DEFAULT 'shared'::text NOT NULL,
    key_client_id text,
    paused_from jsonb,
    CONSTRAINT connections_pkey PRIMARY KEY (id),
    CONSTRAINT connections_provider_external_id_key UNIQUE (provider, external_id),
    CONSTRAINT connections_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE,
    CONSTRAINT connections_key_source_check CHECK ((key_source = ANY (ARRAY['shared'::text, 'own'::text]))),
    CONSTRAINT connections_sync_window_days_check CHECK (((sync_window_days IS NULL) OR ((sync_window_days >= 0) AND (sync_window_days <= 3650)))),
    CONSTRAINT connections_id_short_id CHECK (public.is_short_id(id)),
    CONSTRAINT connections_user_id_short_id CHECK (public.is_short_id(user_id))
);
CREATE INDEX connections_poll_due_idx ON public.connections (next_poll_at) WHERE (status = 'connected'::text);
CREATE INDEX connections_user_idx ON public.connections (user_id);

CREATE TABLE public.feature_overrides (
    id text COLLATE "C" DEFAULT public.gen_short_id() NOT NULL,
    feature_key text NOT NULL,
    user_id text COLLATE "C",
    value boolean NOT NULL,
    changed_by text COLLATE "C",
    changed_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT feature_overrides_pkey PRIMARY KEY (id),
    CONSTRAINT feature_overrides_changed_by_fkey FOREIGN KEY (changed_by) REFERENCES public.users(id) ON DELETE SET NULL,
    CONSTRAINT feature_overrides_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE,
    CONSTRAINT feature_overrides_id_short_id CHECK (public.is_short_id(id)),
    CONSTRAINT feature_overrides_user_id_short_id CHECK (public.is_short_id(user_id)),
    CONSTRAINT feature_overrides_changed_by_short_id CHECK (public.is_short_id(changed_by))
);
CREATE INDEX feature_overrides_changed_by_idx ON public.feature_overrides (changed_by) WHERE (changed_by IS NOT NULL);
CREATE UNIQUE INDEX feature_overrides_everyone_key ON public.feature_overrides (feature_key) WHERE (user_id IS NULL);
CREATE INDEX feature_overrides_user_idx ON public.feature_overrides (user_id) WHERE (user_id IS NOT NULL);
CREATE UNIQUE INDEX feature_overrides_user_key ON public.feature_overrides (feature_key, user_id) WHERE (user_id IS NOT NULL);

CREATE TABLE public.jev_keys (
    user_id text COLLATE "C" NOT NULL,
    key_ciphertext bytea NOT NULL,
    key_nonce bytea NOT NULL,
    key_version integer NOT NULL,
    last_four text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT jev_keys_pkey PRIMARY KEY (user_id),
    CONSTRAINT jev_keys_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE,
    CONSTRAINT jev_keys_user_id_short_id CHECK (public.is_short_id(user_id))
);

CREATE TABLE public.month_notes (
    budget_id text COLLATE "C" NOT NULL,
    month date NOT NULL,
    note text DEFAULT ''::text NOT NULL,
    deleted boolean DEFAULT false NOT NULL,
    CONSTRAINT month_notes_pkey PRIMARY KEY (budget_id, month),
    CONSTRAINT month_notes_budget_id_fkey FOREIGN KEY (budget_id) REFERENCES public.budgets(id) ON DELETE CASCADE,
    CONSTRAINT month_notes_budget_id_short_id CHECK (public.is_short_id(budget_id))
);
CREATE CONSTRAINT TRIGGER budget_revision_bump AFTER INSERT OR DELETE OR UPDATE ON public.month_notes DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.budget_revision_bump();

CREATE TABLE public.oauth_grants (
    id text COLLATE "C" DEFAULT public.gen_short_id() NOT NULL,
    user_id text COLLATE "C" NOT NULL,
    client_id text NOT NULL,
    scope text NOT NULL,
    resource text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    revoked_at timestamp with time zone,
    idp text,
    CONSTRAINT oauth_grants_pkey PRIMARY KEY (id),
    CONSTRAINT oauth_grants_client_id_fkey FOREIGN KEY (client_id) REFERENCES public.oauth_clients(client_id) ON DELETE CASCADE,
    CONSTRAINT oauth_grants_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE,
    CONSTRAINT oauth_grants_id_short_id CHECK (public.is_short_id(id)),
    CONSTRAINT oauth_grants_user_id_short_id CHECK (public.is_short_id(user_id))
);
CREATE INDEX oauth_grants_user_idx ON public.oauth_grants (user_id);

CREATE TABLE public.oauth_refresh_tokens (
    token_hash text NOT NULL,
    grant_id text COLLATE "C" NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    used_at timestamp with time zone,
    CONSTRAINT oauth_refresh_tokens_pkey PRIMARY KEY (token_hash),
    CONSTRAINT oauth_refresh_tokens_grant_id_fkey FOREIGN KEY (grant_id) REFERENCES public.oauth_grants(id) ON DELETE CASCADE,
    CONSTRAINT oauth_refresh_tokens_grant_id_short_id CHECK (public.is_short_id(grant_id))
);
CREATE INDEX oauth_refresh_tokens_grant_idx ON public.oauth_refresh_tokens (grant_id);

CREATE TABLE public.rename_rule_applies (
    id text COLLATE "C" DEFAULT public.gen_short_id() NOT NULL,
    budget_id text COLLATE "C" NOT NULL,
    rule_id text COLLATE "C" NOT NULL,
    user_id text COLLATE "C",
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    reverted_at timestamp with time zone,
    CONSTRAINT rename_rule_applies_pkey PRIMARY KEY (id),
    CONSTRAINT rename_rule_applies_budget_id_fkey FOREIGN KEY (budget_id) REFERENCES public.budgets(id) ON DELETE CASCADE,
    CONSTRAINT rename_rule_applies_id_short_id CHECK (public.is_short_id(id)),
    CONSTRAINT rename_rule_applies_budget_id_short_id CHECK (public.is_short_id(budget_id)),
    CONSTRAINT rename_rule_applies_rule_id_short_id CHECK (public.is_short_id(rule_id)),
    CONSTRAINT rename_rule_applies_user_id_short_id CHECK (public.is_short_id(user_id))
);
CREATE INDEX rename_rule_applies_budget_idx ON public.rename_rule_applies (budget_id, created_at DESC);

CREATE TABLE public.user_avatars (
    user_id text COLLATE "C" NOT NULL,
    content_type text NOT NULL,
    bytes bytea NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT user_avatars_pkey PRIMARY KEY (user_id),
    CONSTRAINT user_avatars_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE,
    CONSTRAINT user_avatars_user_id_short_id CHECK (public.is_short_id(user_id))
);

CREATE TABLE public.user_passwords (
    user_id text COLLATE "C" NOT NULL,
    password_hash text NOT NULL,
    must_change boolean DEFAULT false NOT NULL,
    temp_expires_at timestamp with time zone,
    session_version integer DEFAULT 1 NOT NULL,
    changed_at timestamp with time zone DEFAULT now() NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT user_passwords_pkey PRIMARY KEY (user_id),
    CONSTRAINT user_passwords_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE,
    CONSTRAINT user_passwords_user_id_short_id CHECK (public.is_short_id(user_id))
);

CREATE TABLE jobs.job_attempts (
    run_id text COLLATE "C" NOT NULL,
    attempt_no integer NOT NULL,
    worker_id text,
    started_at timestamp with time zone DEFAULT now() NOT NULL,
    finished_at timestamp with time zone,
    status text DEFAULT 'running'::text NOT NULL,
    error_message text,
    error_stack text,
    error_code text,
    CONSTRAINT job_attempts_pkey PRIMARY KEY (run_id, attempt_no),
    CONSTRAINT job_attempts_run_id_fkey FOREIGN KEY (run_id) REFERENCES jobs.job_runs(id) ON DELETE CASCADE,
    CONSTRAINT job_attempts_status_check CHECK ((status = ANY (ARRAY['running'::text, 'succeeded'::text, 'failed'::text, 'cancelled'::text]))),
    CONSTRAINT job_attempts_run_id_short_id CHECK (public.is_short_id(run_id))
);

CREATE TABLE jobs.job_logs (
    id bigint GENERATED ALWAYS AS IDENTITY,
    run_id text COLLATE "C" NOT NULL,
    attempt_no integer NOT NULL,
    ts timestamp with time zone DEFAULT now() NOT NULL,
    level text NOT NULL,
    message text NOT NULL,
    fields jsonb,
    CONSTRAINT job_logs_pkey PRIMARY KEY (id),
    CONSTRAINT job_logs_run_id_fkey FOREIGN KEY (run_id) REFERENCES jobs.job_runs(id) ON DELETE CASCADE,
    CONSTRAINT job_logs_level_check CHECK ((level = ANY (ARRAY['debug'::text, 'info'::text, 'warn'::text, 'error'::text]))),
    CONSTRAINT job_logs_run_id_short_id CHECK (public.is_short_id(run_id))
);
CREATE INDEX job_logs_run_idx ON jobs.job_logs (run_id, attempt_no, id);
CREATE INDEX job_logs_ts_idx ON jobs.job_logs (ts);

CREATE TABLE public.budget_members (
    budget_id text COLLATE "C" NOT NULL,
    user_id text COLLATE "C" NOT NULL,
    added_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT budget_members_pkey PRIMARY KEY (budget_id, user_id),
    CONSTRAINT budget_members_budget_id_fkey FOREIGN KEY (budget_id) REFERENCES public.budgets(id) ON DELETE CASCADE,
    CONSTRAINT budget_members_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE,
    CONSTRAINT budget_members_budget_id_short_id CHECK (public.is_short_id(budget_id)),
    CONSTRAINT budget_members_user_id_short_id CHECK (public.is_short_id(user_id))
);
CREATE INDEX budget_members_user_idx ON public.budget_members (user_id);
CREATE CONSTRAINT TRIGGER budget_revision_bump AFTER INSERT OR DELETE OR UPDATE ON public.budget_members DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.budget_revision_bump();

CREATE TABLE public.oauth_codes (
    code_hash text NOT NULL,
    grant_id text COLLATE "C" NOT NULL,
    redirect_uri text NOT NULL,
    code_challenge text NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    consumed_at timestamp with time zone,
    CONSTRAINT oauth_codes_pkey PRIMARY KEY (code_hash),
    CONSTRAINT oauth_codes_grant_id_fkey FOREIGN KEY (grant_id) REFERENCES public.oauth_grants(id) ON DELETE CASCADE,
    CONSTRAINT oauth_codes_grant_id_short_id CHECK (public.is_short_id(grant_id))
);
CREATE INDEX oauth_codes_expires_idx ON public.oauth_codes (expires_at);

CREATE TABLE public.accounts (
    id text COLLATE "C" DEFAULT public.gen_short_id() NOT NULL,
    budget_id text COLLATE "C" NOT NULL,
    name text NOT NULL,
    type text NOT NULL,
    account_group public.account_group NOT NULL,
    on_budget boolean DEFAULT true NOT NULL,
    cleared_balance bigint DEFAULT 0 NOT NULL,
    uncleared_balance bigint DEFAULT 0 NOT NULL,
    last_reconciled_at timestamp with time zone,
    sort_order integer DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    closed boolean DEFAULT false NOT NULL,
    note text,
    transfer_payee_id text COLLATE "C",
    direct_import_linked boolean DEFAULT false NOT NULL,
    direct_import_in_error boolean DEFAULT false NOT NULL,
    debt_interest_rates jsonb,
    debt_minimum_payments jsonb,
    debt_escrow_amounts jsonb,
    deleted boolean DEFAULT false NOT NULL,
    connection_id text COLLATE "C",
    external_account_id text,
    institution text,
    user_id text COLLATE "C",
    currency text,
    CONSTRAINT accounts_pkey PRIMARY KEY (id),
    CONSTRAINT accounts_budget_id_fkey FOREIGN KEY (budget_id) REFERENCES public.budgets(id) ON DELETE CASCADE,
    CONSTRAINT accounts_connection_id_fkey FOREIGN KEY (connection_id) REFERENCES public.connections(id) ON DELETE SET NULL,
    CONSTRAINT accounts_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE SET NULL,
    CONSTRAINT accounts_currency_iso4217 CHECK ((currency ~ '^[A-Z]{3}$'::text)),
    CONSTRAINT accounts_type_check CHECK ((type = ANY (ARRAY['checking'::text, 'savings'::text, 'cash'::text, 'creditCard'::text, 'lineOfCredit'::text, 'otherAsset'::text, 'otherLiability'::text, 'mortgage'::text, 'autoLoan'::text, 'studentLoan'::text, 'personalLoan'::text, 'medicalDebt'::text, 'otherDebt'::text]))),
    CONSTRAINT accounts_id_short_id CHECK (public.is_short_id(id)),
    CONSTRAINT accounts_budget_id_short_id CHECK (public.is_short_id(budget_id)),
    CONSTRAINT accounts_transfer_payee_id_short_id CHECK (public.is_short_id(transfer_payee_id)),
    CONSTRAINT accounts_connection_id_short_id CHECK (public.is_short_id(connection_id)),
    CONSTRAINT accounts_user_id_short_id CHECK (public.is_short_id(user_id))
);
CREATE INDEX accounts_budget_idx ON public.accounts (budget_id);
CREATE UNIQUE INDEX accounts_link_unique ON public.accounts (connection_id, external_account_id) WHERE ((connection_id IS NOT NULL) AND (external_account_id IS NOT NULL));
CREATE INDEX accounts_user_idx ON public.accounts (user_id);
CREATE CONSTRAINT TRIGGER budget_revision_bump AFTER INSERT OR DELETE OR UPDATE ON public.accounts DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.budget_revision_bump();

CREATE TABLE public.category_groups (
    id text COLLATE "C" DEFAULT public.gen_short_id() NOT NULL,
    budget_id text COLLATE "C" NOT NULL,
    name text NOT NULL,
    sort_order integer DEFAULT 0 NOT NULL,
    is_credit_card_payments boolean DEFAULT false NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    hidden boolean DEFAULT false NOT NULL,
    internal boolean DEFAULT false NOT NULL,
    deleted boolean DEFAULT false NOT NULL,
    account_id text COLLATE "C",
    CONSTRAINT category_groups_pkey PRIMARY KEY (id),
    CONSTRAINT category_groups_account_id_fkey FOREIGN KEY (account_id) REFERENCES public.accounts(id) ON DELETE SET NULL,
    CONSTRAINT category_groups_budget_id_fkey FOREIGN KEY (budget_id) REFERENCES public.budgets(id) ON DELETE CASCADE,
    CONSTRAINT category_groups_id_short_id CHECK (public.is_short_id(id)),
    CONSTRAINT category_groups_budget_id_short_id CHECK (public.is_short_id(budget_id)),
    CONSTRAINT category_groups_account_id_short_id CHECK (public.is_short_id(account_id))
);
CREATE INDEX category_groups_account_idx ON public.category_groups (account_id);
CREATE INDEX category_groups_budget_idx ON public.category_groups (budget_id);
CREATE CONSTRAINT TRIGGER budget_revision_bump AFTER INSERT OR DELETE OR UPDATE ON public.category_groups DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.budget_revision_bump();

CREATE TABLE public.connection_account_backfill (
    account_id text COLLATE "C" NOT NULL,
    cursor text,
    before_date date NOT NULL,
    rows_pulled integer DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT connection_account_backfill_pkey PRIMARY KEY (account_id),
    CONSTRAINT connection_account_backfill_account_id_fkey FOREIGN KEY (account_id) REFERENCES public.accounts(id) ON DELETE CASCADE,
    CONSTRAINT connection_account_backfill_account_id_short_id CHECK (public.is_short_id(account_id))
);

CREATE TABLE public.category_bundles (
    id text COLLATE "C" DEFAULT public.gen_short_id() NOT NULL,
    budget_id text COLLATE "C" NOT NULL,
    group_id text COLLATE "C" NOT NULL,
    name text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT category_bundles_pkey PRIMARY KEY (id),
    CONSTRAINT category_bundles_budget_id_fkey FOREIGN KEY (budget_id) REFERENCES public.budgets(id) ON DELETE CASCADE,
    CONSTRAINT category_bundles_group_id_fkey FOREIGN KEY (group_id) REFERENCES public.category_groups(id) ON DELETE CASCADE,
    CONSTRAINT category_bundles_id_short_id CHECK (public.is_short_id(id)),
    CONSTRAINT category_bundles_budget_id_short_id CHECK (public.is_short_id(budget_id)),
    CONSTRAINT category_bundles_group_id_short_id CHECK (public.is_short_id(group_id))
);
CREATE INDEX category_bundles_budget_idx ON public.category_bundles (budget_id);
CREATE INDEX category_bundles_group_idx ON public.category_bundles (group_id);
CREATE CONSTRAINT TRIGGER budget_revision_bump AFTER INSERT OR DELETE OR UPDATE ON public.category_bundles DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.budget_revision_bump();

CREATE TABLE public.categories (
    id text COLLATE "C" DEFAULT public.gen_short_id() NOT NULL,
    budget_id text COLLATE "C" NOT NULL,
    group_id text COLLATE "C" NOT NULL,
    name text NOT NULL,
    sort_order integer DEFAULT 0 NOT NULL,
    note text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    hidden boolean DEFAULT false NOT NULL,
    internal boolean DEFAULT false NOT NULL,
    deleted boolean DEFAULT false NOT NULL,
    goal_type text,
    goal_needs_whole_amount boolean,
    goal_day integer,
    goal_cadence integer,
    goal_cadence_frequency integer,
    goal_creation_month date,
    goal_target bigint,
    goal_target_date date,
    goal_snoozed_at timestamp with time zone,
    user_id text COLLATE "C",
    bundle_id text COLLATE "C",
    account_id text COLLATE "C",
    CONSTRAINT categories_pkey PRIMARY KEY (id),
    CONSTRAINT categories_account_id_fkey FOREIGN KEY (account_id) REFERENCES public.accounts(id) ON DELETE SET NULL,
    CONSTRAINT categories_budget_id_fkey FOREIGN KEY (budget_id) REFERENCES public.budgets(id) ON DELETE CASCADE,
    CONSTRAINT categories_bundle_id_fkey FOREIGN KEY (bundle_id) REFERENCES public.category_bundles(id) ON DELETE SET NULL,
    CONSTRAINT categories_group_id_fkey FOREIGN KEY (group_id) REFERENCES public.category_groups(id) ON DELETE CASCADE,
    CONSTRAINT categories_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE SET NULL,
    CONSTRAINT categories_goal_cadence_check CHECK (((goal_cadence >= 0) AND (goal_cadence <= 14))),
    CONSTRAINT categories_goal_type_check CHECK ((goal_type = ANY (ARRAY['TB'::text, 'TBD'::text, 'MF'::text, 'NEED'::text, 'DEBT'::text]))),
    CONSTRAINT categories_id_short_id CHECK (public.is_short_id(id)),
    CONSTRAINT categories_budget_id_short_id CHECK (public.is_short_id(budget_id)),
    CONSTRAINT categories_group_id_short_id CHECK (public.is_short_id(group_id)),
    CONSTRAINT categories_user_id_short_id CHECK (public.is_short_id(user_id)),
    CONSTRAINT categories_bundle_id_short_id CHECK (public.is_short_id(bundle_id)),
    CONSTRAINT categories_account_id_short_id CHECK (public.is_short_id(account_id))
);
CREATE INDEX categories_account_idx ON public.categories (account_id);
CREATE INDEX categories_budget_idx ON public.categories (budget_id);
CREATE INDEX categories_group_idx ON public.categories (group_id);
CREATE INDEX categories_user_idx ON public.categories (user_id);
CREATE CONSTRAINT TRIGGER budget_revision_bump AFTER INSERT OR DELETE OR UPDATE ON public.categories DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.budget_revision_bump();

CREATE TABLE public.category_notes (
    budget_id text COLLATE "C" NOT NULL,
    category_id text COLLATE "C" NOT NULL,
    month date NOT NULL,
    note text DEFAULT ''::text NOT NULL,
    CONSTRAINT category_notes_pkey PRIMARY KEY (budget_id, category_id, month),
    CONSTRAINT category_notes_budget_id_fkey FOREIGN KEY (budget_id) REFERENCES public.budgets(id) ON DELETE CASCADE,
    CONSTRAINT category_notes_category_id_fkey FOREIGN KEY (category_id) REFERENCES public.categories(id) ON DELETE CASCADE,
    CONSTRAINT category_notes_budget_id_short_id CHECK (public.is_short_id(budget_id)),
    CONSTRAINT category_notes_category_id_short_id CHECK (public.is_short_id(category_id))
);
CREATE INDEX category_notes_budget_month_idx ON public.category_notes (budget_id, month);
CREATE CONSTRAINT TRIGGER budget_revision_bump AFTER INSERT OR DELETE OR UPDATE ON public.category_notes DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.budget_revision_bump();

CREATE TABLE public.category_targets (
    id text COLLATE "C" DEFAULT public.gen_short_id() NOT NULL,
    budget_id text COLLATE "C" NOT NULL,
    category_id text COLLATE "C" NOT NULL,
    kind text NOT NULL,
    amount_cents bigint NOT NULL,
    config jsonb DEFAULT '{}'::jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    snooze_month integer,
    CONSTRAINT category_targets_pkey PRIMARY KEY (id),
    CONSTRAINT category_targets_category_id_key UNIQUE (category_id),
    CONSTRAINT category_targets_budget_id_fkey FOREIGN KEY (budget_id) REFERENCES public.budgets(id) ON DELETE CASCADE,
    CONSTRAINT category_targets_category_id_fkey FOREIGN KEY (category_id) REFERENCES public.categories(id) ON DELETE CASCADE,
    CONSTRAINT category_targets_amount_cents_check CHECK ((amount_cents >= 0)),
    CONSTRAINT category_targets_kind_check CHECK ((kind = ANY (ARRAY['weekly'::text, 'monthly'::text, 'yearly'::text, 'custom'::text]))),
    CONSTRAINT category_targets_id_short_id CHECK (public.is_short_id(id)),
    CONSTRAINT category_targets_budget_id_short_id CHECK (public.is_short_id(budget_id)),
    CONSTRAINT category_targets_category_id_short_id CHECK (public.is_short_id(category_id))
);
CREATE INDEX category_targets_budget_id_idx ON public.category_targets (budget_id);
CREATE CONSTRAINT TRIGGER budget_revision_bump AFTER INSERT OR DELETE OR UPDATE ON public.category_targets DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.budget_revision_bump();

CREATE TABLE public.payees (
    id text COLLATE "C" DEFAULT public.gen_short_id() NOT NULL,
    budget_id text COLLATE "C" NOT NULL,
    name text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    transfer_account_id text COLLATE "C",
    deleted boolean DEFAULT false NOT NULL,
    hidden boolean DEFAULT false NOT NULL,
    default_category_id text COLLATE "C",
    transfer_rule text,
    transfer_rule_account_id text COLLATE "C",
    CONSTRAINT payees_pkey PRIMARY KEY (id),
    CONSTRAINT payees_budget_id_name_key UNIQUE (budget_id, name),
    CONSTRAINT payees_budget_id_fkey FOREIGN KEY (budget_id) REFERENCES public.budgets(id) ON DELETE CASCADE,
    CONSTRAINT payees_default_category_id_fkey FOREIGN KEY (default_category_id) REFERENCES public.categories(id) ON DELETE SET NULL,
    CONSTRAINT payees_transfer_account_id_fkey FOREIGN KEY (transfer_account_id) REFERENCES public.accounts(id) ON DELETE SET NULL,
    CONSTRAINT payees_transfer_rule_account_id_fkey FOREIGN KEY (transfer_rule_account_id) REFERENCES public.accounts(id) ON DELETE SET NULL,
    CONSTRAINT payees_transfer_rule_check CHECK (transfer_rule = 'account'),
    CONSTRAINT payees_id_short_id CHECK (public.is_short_id(id)),
    CONSTRAINT payees_budget_id_short_id CHECK (public.is_short_id(budget_id)),
    CONSTRAINT payees_transfer_account_id_short_id CHECK (public.is_short_id(transfer_account_id)),
    CONSTRAINT payees_default_category_id_short_id CHECK (public.is_short_id(default_category_id)),
    CONSTRAINT payees_transfer_rule_account_id_short_id CHECK (public.is_short_id(transfer_rule_account_id))
);
CREATE INDEX payees_budget_idx ON public.payees (budget_id);
CREATE INDEX payees_transfer_account_idx ON public.payees (transfer_account_id) WHERE (transfer_account_id IS NOT NULL);
CREATE CONSTRAINT TRIGGER budget_revision_bump AFTER INSERT OR DELETE OR UPDATE ON public.payees DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.budget_revision_bump();

CREATE TABLE public.scheduled_transactions (
    id text COLLATE "C" DEFAULT public.gen_short_id() NOT NULL,
    budget_id text COLLATE "C" NOT NULL,
    account_id text COLLATE "C" NOT NULL,
    date_first date NOT NULL,
    date_next date NOT NULL,
    frequency text NOT NULL,
    amount bigint DEFAULT 0 NOT NULL,
    memo text,
    flag_color text,
    flag_name text,
    payee_id text COLLATE "C",
    category_id text COLLATE "C",
    transfer_account_id text COLLATE "C",
    deleted boolean DEFAULT false NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT scheduled_transactions_pkey PRIMARY KEY (id),
    CONSTRAINT scheduled_transactions_account_id_fkey FOREIGN KEY (account_id) REFERENCES public.accounts(id) ON DELETE CASCADE,
    CONSTRAINT scheduled_transactions_budget_id_fkey FOREIGN KEY (budget_id) REFERENCES public.budgets(id) ON DELETE CASCADE,
    CONSTRAINT scheduled_transactions_category_id_fkey FOREIGN KEY (category_id) REFERENCES public.categories(id) ON DELETE SET NULL,
    CONSTRAINT scheduled_transactions_payee_id_fkey FOREIGN KEY (payee_id) REFERENCES public.payees(id) ON DELETE SET NULL,
    CONSTRAINT scheduled_transactions_flag_color_check CHECK ((flag_color = ANY (ARRAY['red'::text, 'orange'::text, 'yellow'::text, 'green'::text, 'blue'::text, 'purple'::text, ''::text]))),
    CONSTRAINT scheduled_transactions_frequency_check CHECK ((frequency = ANY (ARRAY['never'::text, 'daily'::text, 'weekly'::text, 'everyOtherWeek'::text, 'twiceAMonth'::text, 'every4Weeks'::text, 'monthly'::text, 'everyOtherMonth'::text, 'every3Months'::text, 'every4Months'::text, 'twiceAYear'::text, 'yearly'::text, 'everyOtherYear'::text]))),
    CONSTRAINT scheduled_transactions_id_short_id CHECK (public.is_short_id(id)),
    CONSTRAINT scheduled_transactions_budget_id_short_id CHECK (public.is_short_id(budget_id)),
    CONSTRAINT scheduled_transactions_account_id_short_id CHECK (public.is_short_id(account_id)),
    CONSTRAINT scheduled_transactions_payee_id_short_id CHECK (public.is_short_id(payee_id)),
    CONSTRAINT scheduled_transactions_category_id_short_id CHECK (public.is_short_id(category_id)),
    CONSTRAINT scheduled_transactions_transfer_account_id_short_id CHECK (public.is_short_id(transfer_account_id))
);
CREATE INDEX scheduled_transactions_account_idx ON public.scheduled_transactions (account_id);
CREATE INDEX scheduled_transactions_budget_idx ON public.scheduled_transactions (budget_id);
CREATE CONSTRAINT TRIGGER budget_revision_bump AFTER INSERT OR DELETE OR UPDATE ON public.scheduled_transactions DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.budget_revision_bump();

CREATE TABLE public.transfer_assignments (
    id text COLLATE "C" DEFAULT public.gen_short_id() NOT NULL,
    budget_id text COLLATE "C" NOT NULL,
    account_id text COLLATE "C",
    rule_id text COLLATE "C",
    rule_created boolean DEFAULT false NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    undone_at timestamp with time zone,
    payee_id text COLLATE "C",
    category_id text COLLATE "C",
    CONSTRAINT transfer_assignments_pkey PRIMARY KEY (id),
    CONSTRAINT transfer_assignments_account_id_fkey FOREIGN KEY (account_id) REFERENCES public.accounts(id) ON DELETE CASCADE,
    CONSTRAINT transfer_assignments_budget_id_fkey FOREIGN KEY (budget_id) REFERENCES public.budgets(id) ON DELETE CASCADE,
    CONSTRAINT transfer_assignments_category_id_fkey FOREIGN KEY (category_id) REFERENCES public.categories(id) ON DELETE SET NULL,
    CONSTRAINT transfer_assignments_payee_id_fkey FOREIGN KEY (payee_id) REFERENCES public.payees(id) ON DELETE CASCADE,
    CONSTRAINT transfer_assignments_id_short_id CHECK (public.is_short_id(id)),
    CONSTRAINT transfer_assignments_budget_id_short_id CHECK (public.is_short_id(budget_id)),
    CONSTRAINT transfer_assignments_account_id_short_id CHECK (public.is_short_id(account_id)),
    CONSTRAINT transfer_assignments_rule_id_short_id CHECK (public.is_short_id(rule_id)),
    CONSTRAINT transfer_assignments_payee_id_short_id CHECK (public.is_short_id(payee_id)),
    CONSTRAINT transfer_assignments_category_id_short_id CHECK (public.is_short_id(category_id))
);
CREATE INDEX transfer_assignments_budget_idx ON public.transfer_assignments (budget_id, created_at DESC);
CREATE INDEX transfer_assignments_payee_idx ON public.transfer_assignments (budget_id, payee_id) WHERE (payee_id IS NOT NULL);

CREATE TABLE public.transfer_payee_former_names (
    payee_id text COLLATE "C" NOT NULL,
    budget_id text COLLATE "C" NOT NULL,
    name text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT transfer_payee_former_names_pkey PRIMARY KEY (payee_id, name),
    CONSTRAINT transfer_payee_former_names_payee_id_fkey FOREIGN KEY (payee_id) REFERENCES public.payees(id) ON DELETE CASCADE,
    CONSTRAINT transfer_payee_former_names_payee_id_short_id CHECK (public.is_short_id(payee_id)),
    CONSTRAINT transfer_payee_former_names_budget_id_short_id CHECK (public.is_short_id(budget_id))
);
CREATE INDEX transfer_payee_former_names_budget_idx ON public.transfer_payee_former_names (budget_id);

CREATE TABLE public.txn_repeat_rules (
    id text COLLATE "C" DEFAULT public.gen_short_id() NOT NULL,
    budget_id text COLLATE "C" NOT NULL,
    account_id text COLLATE "C" NOT NULL,
    payee_id text COLLATE "C",
    category_id text COLLATE "C",
    memo text,
    amount bigint NOT NULL,
    frequency text NOT NULL,
    next_due_date date NOT NULL,
    month_last_day boolean DEFAULT false NOT NULL,
    deleted boolean DEFAULT false NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT txn_repeat_rules_pkey PRIMARY KEY (id),
    CONSTRAINT txn_repeat_rules_account_id_fkey FOREIGN KEY (account_id) REFERENCES public.accounts(id) ON DELETE CASCADE,
    CONSTRAINT txn_repeat_rules_budget_id_fkey FOREIGN KEY (budget_id) REFERENCES public.budgets(id) ON DELETE CASCADE,
    CONSTRAINT txn_repeat_rules_category_id_fkey FOREIGN KEY (category_id) REFERENCES public.categories(id) ON DELETE SET NULL,
    CONSTRAINT txn_repeat_rules_payee_id_fkey FOREIGN KEY (payee_id) REFERENCES public.payees(id) ON DELETE SET NULL,
    CONSTRAINT txn_repeat_rules_frequency_check CHECK ((frequency = ANY (ARRAY['weekly'::text, 'every-other-week'::text, 'monthly'::text, 'every-other-month'::text, 'quarterly'::text, 'annually'::text]))),
    CONSTRAINT txn_repeat_rules_id_short_id CHECK (public.is_short_id(id)),
    CONSTRAINT txn_repeat_rules_budget_id_short_id CHECK (public.is_short_id(budget_id)),
    CONSTRAINT txn_repeat_rules_account_id_short_id CHECK (public.is_short_id(account_id)),
    CONSTRAINT txn_repeat_rules_payee_id_short_id CHECK (public.is_short_id(payee_id)),
    CONSTRAINT txn_repeat_rules_category_id_short_id CHECK (public.is_short_id(category_id))
);
CREATE INDEX txn_repeat_rules_account_idx ON public.txn_repeat_rules (account_id);
CREATE INDEX txn_repeat_rules_budget_idx ON public.txn_repeat_rules (budget_id);
CREATE CONSTRAINT TRIGGER budget_revision_bump AFTER INSERT OR DELETE OR UPDATE ON public.txn_repeat_rules DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.budget_revision_bump();

CREATE TABLE public.assignments (
    id text COLLATE "C" DEFAULT public.gen_short_id() NOT NULL,
    budget_id text COLLATE "C" NOT NULL,
    month date NOT NULL,
    category_id text COLLATE "C" NOT NULL,
    budgeted bigint DEFAULT 0 NOT NULL,
    CONSTRAINT assignments_pkey PRIMARY KEY (id),
    CONSTRAINT assignments_budget_id_month_category_id_key UNIQUE (budget_id, month, category_id),
    CONSTRAINT assignments_budget_id_fkey FOREIGN KEY (budget_id) REFERENCES public.budgets(id) ON DELETE CASCADE,
    CONSTRAINT assignments_category_id_fkey FOREIGN KEY (category_id) REFERENCES public.categories(id) ON DELETE CASCADE,
    CONSTRAINT assignments_id_short_id CHECK (public.is_short_id(id)),
    CONSTRAINT assignments_budget_id_short_id CHECK (public.is_short_id(budget_id)),
    CONSTRAINT assignments_category_id_short_id CHECK (public.is_short_id(category_id))
);
CREATE INDEX assignments_budget_month_idx ON public.assignments (budget_id, month);
CREATE CONSTRAINT TRIGGER budget_revision_bump AFTER INSERT OR DELETE OR UPDATE ON public.assignments DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.budget_revision_bump();

CREATE TABLE public.payee_locations (
    id text COLLATE "C" DEFAULT public.gen_short_id() NOT NULL,
    budget_id text COLLATE "C" NOT NULL,
    payee_id text COLLATE "C" NOT NULL,
    latitude text NOT NULL,
    longitude text NOT NULL,
    deleted boolean DEFAULT false NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT payee_locations_pkey PRIMARY KEY (id),
    CONSTRAINT payee_locations_budget_id_fkey FOREIGN KEY (budget_id) REFERENCES public.budgets(id) ON DELETE CASCADE,
    CONSTRAINT payee_locations_payee_id_fkey FOREIGN KEY (payee_id) REFERENCES public.payees(id) ON DELETE CASCADE,
    CONSTRAINT payee_locations_id_short_id CHECK (public.is_short_id(id)),
    CONSTRAINT payee_locations_budget_id_short_id CHECK (public.is_short_id(budget_id)),
    CONSTRAINT payee_locations_payee_id_short_id CHECK (public.is_short_id(payee_id))
);
CREATE INDEX payee_locations_budget_idx ON public.payee_locations (budget_id);
CREATE INDEX payee_locations_payee_idx ON public.payee_locations (payee_id);
CREATE CONSTRAINT TRIGGER budget_revision_bump AFTER INSERT OR DELETE OR UPDATE ON public.payee_locations DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.budget_revision_bump();

CREATE TABLE public.payee_renaming_rules (
    id text COLLATE "C" DEFAULT public.gen_short_id() NOT NULL,
    budget_id text COLLATE "C" NOT NULL,
    payee_id text COLLATE "C" NOT NULL,
    match_type text NOT NULL,
    condition text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    seq bigint GENERATED ALWAYS AS IDENTITY,
    CONSTRAINT payee_renaming_rules_pkey PRIMARY KEY (id),
    CONSTRAINT payee_renaming_rules_budget_id_fkey FOREIGN KEY (budget_id) REFERENCES public.budgets(id) ON DELETE CASCADE,
    CONSTRAINT payee_renaming_rules_payee_id_fkey FOREIGN KEY (payee_id) REFERENCES public.payees(id) ON DELETE CASCADE,
    CONSTRAINT payee_renaming_rules_condition_check CHECK ((condition <> ''::text)),
    CONSTRAINT payee_renaming_rules_match_type_check CHECK ((match_type = ANY (ARRAY['is'::text, 'contains'::text, 'starts_with'::text, 'ends_with'::text]))),
    CONSTRAINT payee_renaming_rules_id_short_id CHECK (public.is_short_id(id)),
    CONSTRAINT payee_renaming_rules_budget_id_short_id CHECK (public.is_short_id(budget_id)),
    CONSTRAINT payee_renaming_rules_payee_id_short_id CHECK (public.is_short_id(payee_id))
);
CREATE UNIQUE INDEX payee_renaming_rules_exact_key ON public.payee_renaming_rules (budget_id, match_type, condition);
CREATE INDEX payee_renaming_rules_payee_idx ON public.payee_renaming_rules (payee_id);

CREATE TABLE public.scheduled_subtransactions (
    id text COLLATE "C" DEFAULT public.gen_short_id() NOT NULL,
    budget_id text COLLATE "C" NOT NULL,
    scheduled_transaction_id text COLLATE "C" NOT NULL,
    amount bigint NOT NULL,
    memo text,
    payee_id text COLLATE "C",
    category_id text COLLATE "C",
    transfer_account_id text COLLATE "C",
    deleted boolean DEFAULT false NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT scheduled_subtransactions_pkey PRIMARY KEY (id),
    CONSTRAINT scheduled_subtransactions_budget_id_fkey FOREIGN KEY (budget_id) REFERENCES public.budgets(id) ON DELETE CASCADE,
    CONSTRAINT scheduled_subtransactions_category_id_fkey FOREIGN KEY (category_id) REFERENCES public.categories(id) ON DELETE SET NULL,
    CONSTRAINT scheduled_subtransactions_payee_id_fkey FOREIGN KEY (payee_id) REFERENCES public.payees(id) ON DELETE SET NULL,
    CONSTRAINT scheduled_subtransactions_scheduled_transaction_id_fkey FOREIGN KEY (scheduled_transaction_id) REFERENCES public.scheduled_transactions(id) ON DELETE CASCADE,
    CONSTRAINT scheduled_subtransactions_id_short_id CHECK (public.is_short_id(id)),
    CONSTRAINT scheduled_subtransactions_budget_id_short_id CHECK (public.is_short_id(budget_id)),
    CONSTRAINT scheduled_subtransactions_scheduled_transaction_id_short_id CHECK (public.is_short_id(scheduled_transaction_id)),
    CONSTRAINT scheduled_subtransactions_payee_id_short_id CHECK (public.is_short_id(payee_id)),
    CONSTRAINT scheduled_subtransactions_category_id_short_id CHECK (public.is_short_id(category_id)),
    CONSTRAINT scheduled_subtransactions_transfer_account_id_short_id CHECK (public.is_short_id(transfer_account_id))
);
CREATE INDEX scheduled_subtransactions_budget_idx ON public.scheduled_subtransactions (budget_id);
CREATE INDEX scheduled_subtransactions_parent_idx ON public.scheduled_subtransactions (scheduled_transaction_id);
CREATE CONSTRAINT TRIGGER budget_revision_bump AFTER INSERT OR DELETE OR UPDATE ON public.scheduled_subtransactions DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.budget_revision_bump();

CREATE TABLE public.transactions (
    id text COLLATE "C" DEFAULT public.gen_short_id() NOT NULL,
    budget_id text COLLATE "C" NOT NULL,
    account_id text COLLATE "C" NOT NULL,
    date date NOT NULL,
    category_id text COLLATE "C",
    memo text,
    cleared public.cleared_status DEFAULT 'uncleared'::public.cleared_status NOT NULL,
    approved boolean DEFAULT true NOT NULL,
    flag_color text,
    repeat text DEFAULT 'never'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    amount bigint NOT NULL,
    payee_id text COLLATE "C",
    flag_name text,
    transfer_account_id text COLLATE "C",
    transfer_transaction_id text COLLATE "C",
    matched_transaction_id text COLLATE "C",
    import_id text,
    import_payee_name text,
    import_payee_name_original text,
    debt_transaction_type text,
    deleted boolean DEFAULT false NOT NULL,
    repeat_rule_id text COLLATE "C",
    occurrence_date date,
    upcoming boolean DEFAULT false NOT NULL,
    CONSTRAINT transactions_pkey PRIMARY KEY (id),
    CONSTRAINT transactions_account_id_fkey FOREIGN KEY (account_id) REFERENCES public.accounts(id) ON DELETE CASCADE,
    CONSTRAINT transactions_budget_id_fkey FOREIGN KEY (budget_id) REFERENCES public.budgets(id) ON DELETE CASCADE,
    CONSTRAINT transactions_category_id_fkey FOREIGN KEY (category_id) REFERENCES public.categories(id) ON DELETE SET NULL,
    CONSTRAINT transactions_payee_id_fkey FOREIGN KEY (payee_id) REFERENCES public.payees(id) ON DELETE SET NULL,
    CONSTRAINT transactions_repeat_rule_id_fkey FOREIGN KEY (repeat_rule_id) REFERENCES public.txn_repeat_rules(id) ON DELETE SET NULL,
    CONSTRAINT transactions_debt_transaction_type_check CHECK ((debt_transaction_type = ANY (ARRAY['payment'::text, 'refund'::text, 'fee'::text, 'interest'::text, 'escrow'::text, 'balanceAdjustment'::text, 'credit'::text, 'charge'::text]))),
    CONSTRAINT transactions_flag_color_check CHECK ((flag_color = ANY (ARRAY['red'::text, 'orange'::text, 'yellow'::text, 'green'::text, 'blue'::text, 'purple'::text, ''::text]))),
    CONSTRAINT transactions_id_short_id CHECK (public.is_short_id(id)),
    CONSTRAINT transactions_budget_id_short_id CHECK (public.is_short_id(budget_id)),
    CONSTRAINT transactions_account_id_short_id CHECK (public.is_short_id(account_id)),
    CONSTRAINT transactions_category_id_short_id CHECK (public.is_short_id(category_id)),
    CONSTRAINT transactions_payee_id_short_id CHECK (public.is_short_id(payee_id)),
    CONSTRAINT transactions_transfer_account_id_short_id CHECK (public.is_short_id(transfer_account_id)),
    CONSTRAINT transactions_transfer_transaction_id_short_id CHECK (public.is_short_id(transfer_transaction_id)),
    CONSTRAINT transactions_matched_transaction_id_short_id CHECK (public.is_short_id(matched_transaction_id)),
    CONSTRAINT transactions_repeat_rule_id_short_id CHECK (public.is_short_id(repeat_rule_id))
);
CREATE INDEX transactions_account_idx ON public.transactions (account_id);
CREATE UNIQUE INDEX transactions_account_import_id_uq ON public.transactions (account_id, import_id) WHERE ((import_id IS NOT NULL) AND (NOT deleted));
CREATE INDEX transactions_budget_idx ON public.transactions (budget_id);
CREATE INDEX transactions_category_idx ON public.transactions (category_id);
CREATE INDEX transactions_date_idx ON public.transactions (date);
CREATE INDEX transactions_payee_idx ON public.transactions (payee_id);
CREATE UNIQUE INDEX transactions_repeat_occurrence_uq ON public.transactions (repeat_rule_id, occurrence_date) WHERE ((repeat_rule_id IS NOT NULL) AND (deleted = false));
CREATE INDEX transactions_upcoming_flip_idx ON public.transactions (upcoming) WHERE (upcoming AND (deleted = false));
CREATE CONSTRAINT TRIGGER budget_revision_bump AFTER INSERT OR DELETE OR UPDATE ON public.transactions DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.budget_revision_bump();

CREATE TABLE public.transfer_assignment_rows (
    assignment_id text COLLATE "C" NOT NULL,
    transaction_id text COLLATE "C" NOT NULL,
    budget_id text COLLATE "C" NOT NULL,
    prev_mark text,
    prev_hint_account_id text COLLATE "C",
    prev_category_id text COLLATE "C",
    counterpart_id text COLLATE "C",
    CONSTRAINT transfer_assignment_rows_pkey PRIMARY KEY (assignment_id, transaction_id),
    CONSTRAINT transfer_assignment_rows_assignment_id_fkey FOREIGN KEY (assignment_id) REFERENCES public.transfer_assignments(id) ON DELETE CASCADE,
    CONSTRAINT transfer_assignment_rows_transaction_id_fkey FOREIGN KEY (transaction_id) REFERENCES public.transactions(id) ON DELETE CASCADE,
    CONSTRAINT transfer_assignment_rows_assignment_id_short_id CHECK (public.is_short_id(assignment_id)),
    CONSTRAINT transfer_assignment_rows_transaction_id_short_id CHECK (public.is_short_id(transaction_id)),
    CONSTRAINT transfer_assignment_rows_budget_id_short_id CHECK (public.is_short_id(budget_id)),
    CONSTRAINT transfer_assignment_rows_prev_hint_account_id_short_id CHECK (public.is_short_id(prev_hint_account_id)),
    CONSTRAINT transfer_assignment_rows_prev_category_id_short_id CHECK (public.is_short_id(prev_category_id)),
    CONSTRAINT transfer_assignment_rows_counterpart_id_short_id CHECK (public.is_short_id(counterpart_id))
);
CREATE INDEX transfer_assignment_rows_transaction_idx ON public.transfer_assignment_rows (transaction_id);

CREATE TABLE public.transfer_hints (
    transaction_id text COLLATE "C" NOT NULL,
    budget_id text COLLATE "C" NOT NULL,
    account_id text COLLATE "C" NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT transfer_hints_pkey PRIMARY KEY (transaction_id),
    CONSTRAINT transfer_hints_account_id_fkey FOREIGN KEY (account_id) REFERENCES public.accounts(id) ON DELETE CASCADE,
    CONSTRAINT transfer_hints_transaction_id_fkey FOREIGN KEY (transaction_id) REFERENCES public.transactions(id) ON DELETE CASCADE,
    CONSTRAINT transfer_hints_transaction_id_short_id CHECK (public.is_short_id(transaction_id)),
    CONSTRAINT transfer_hints_budget_id_short_id CHECK (public.is_short_id(budget_id)),
    CONSTRAINT transfer_hints_account_id_short_id CHECK (public.is_short_id(account_id))
);
CREATE INDEX transfer_hints_budget_idx ON public.transfer_hints (budget_id);

CREATE TABLE public.transfer_links (
    transaction_id text COLLATE "C" NOT NULL,
    budget_id text COLLATE "C" NOT NULL,
    peer_transaction_id text COLLATE "C" NOT NULL,
    method text NOT NULL,
    prev_payee_id text COLLATE "C",
    prev_category_id text COLLATE "C",
    prev_blocked boolean,
    created_mirror boolean DEFAULT false NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT transfer_links_pkey PRIMARY KEY (transaction_id),
    CONSTRAINT transfer_links_transaction_id_fkey FOREIGN KEY (transaction_id) REFERENCES public.transactions(id) ON DELETE CASCADE,
    CONSTRAINT transfer_links_method_check CHECK ((method = ANY (ARRAY['auto'::text, 'rule'::text, 'user'::text]))),
    CONSTRAINT transfer_links_transaction_id_short_id CHECK (public.is_short_id(transaction_id)),
    CONSTRAINT transfer_links_budget_id_short_id CHECK (public.is_short_id(budget_id)),
    CONSTRAINT transfer_links_peer_transaction_id_short_id CHECK (public.is_short_id(peer_transaction_id)),
    CONSTRAINT transfer_links_prev_payee_id_short_id CHECK (public.is_short_id(prev_payee_id)),
    CONSTRAINT transfer_links_prev_category_id_short_id CHECK (public.is_short_id(prev_category_id))
);
CREATE INDEX transfer_links_budget_idx ON public.transfer_links (budget_id);

CREATE TABLE public.transfer_marks (
    transaction_id text COLLATE "C" NOT NULL,
    budget_id text COLLATE "C" NOT NULL,
    state text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    released jsonb,
    CONSTRAINT transfer_marks_pkey PRIMARY KEY (transaction_id),
    CONSTRAINT transfer_marks_transaction_id_fkey FOREIGN KEY (transaction_id) REFERENCES public.transactions(id) ON DELETE CASCADE,
    CONSTRAINT transfer_marks_state_check CHECK ((state = ANY (ARRAY['dismissed'::text, 'outside'::text, 'manual'::text]))),
    CONSTRAINT transfer_marks_transaction_id_short_id CHECK (public.is_short_id(transaction_id)),
    CONSTRAINT transfer_marks_budget_id_short_id CHECK (public.is_short_id(budget_id))
);
CREATE INDEX transfer_marks_budget_idx ON public.transfer_marks (budget_id);

CREATE TABLE public.categorize_attempts (
    transaction_id text COLLATE "C" NOT NULL,
    budget_id text COLLATE "C" NOT NULL,
    outcome text NOT NULL,
    error_kind text,
    attempts integer DEFAULT 1 NOT NULL,
    model text,
    input_fingerprint text NOT NULL,
    last_attempt_at timestamp with time zone DEFAULT now() NOT NULL,
    last_run_id text COLLATE "C",
    hour_calls integer DEFAULT 0 NOT NULL,
    hour_started_at timestamp with time zone,
    CONSTRAINT categorize_attempts_pkey PRIMARY KEY (transaction_id),
    CONSTRAINT categorize_attempts_budget_id_fkey FOREIGN KEY (budget_id) REFERENCES public.budgets(id) ON DELETE CASCADE,
    CONSTRAINT categorize_attempts_last_run_id_fkey FOREIGN KEY (last_run_id) REFERENCES jobs.job_runs(id) ON DELETE SET NULL,
    CONSTRAINT categorize_attempts_transaction_id_fkey FOREIGN KEY (transaction_id) REFERENCES public.transactions(id) ON DELETE CASCADE,
    CONSTRAINT categorize_attempts_transaction_id_short_id CHECK (public.is_short_id(transaction_id)),
    CONSTRAINT categorize_attempts_budget_id_short_id CHECK (public.is_short_id(budget_id)),
    CONSTRAINT categorize_attempts_last_run_id_short_id CHECK (public.is_short_id(last_run_id))
);
CREATE INDEX categorize_attempts_budget_outcome_idx ON public.categorize_attempts (budget_id, outcome, last_attempt_at);
CREATE INDEX categorize_attempts_run_idx ON public.categorize_attempts (last_run_id);

CREATE TABLE public.categorize_decisions (
    transaction_id text COLLATE "C" NOT NULL,
    budget_id text COLLATE "C" NOT NULL,
    category_id text COLLATE "C",
    user_id text COLLATE "C",
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    kind text DEFAULT 'accept'::text NOT NULL,
    transfer_account_id text COLLATE "C",
    prev_marks jsonb,
    CONSTRAINT categorize_decisions_pkey PRIMARY KEY (transaction_id),
    CONSTRAINT categorize_decisions_budget_id_fkey FOREIGN KEY (budget_id) REFERENCES public.budgets(id) ON DELETE CASCADE,
    CONSTRAINT categorize_decisions_category_id_fkey FOREIGN KEY (category_id) REFERENCES public.categories(id) ON DELETE CASCADE,
    CONSTRAINT categorize_decisions_transaction_id_fkey FOREIGN KEY (transaction_id) REFERENCES public.transactions(id) ON DELETE CASCADE,
    CONSTRAINT categorize_decisions_transfer_account_id_fkey FOREIGN KEY (transfer_account_id) REFERENCES public.accounts(id) ON DELETE CASCADE,
    CONSTRAINT categorize_decisions_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE SET NULL,
    CONSTRAINT categorize_decisions_category_check CHECK ((((kind <> 'accept'::text) OR (category_id IS NOT NULL)) AND ((kind <> 'transfer'::text) OR (transfer_account_id IS NOT NULL)))),
    CONSTRAINT categorize_decisions_kind_check CHECK ((kind = ANY (ARRAY['accept'::text, 'skip'::text, 'transfer'::text]))),
    CONSTRAINT categorize_decisions_prev_marks_check CHECK (((prev_marks IS NULL) OR (jsonb_typeof(prev_marks) = 'object'::text))),
    CONSTRAINT categorize_decisions_transaction_id_short_id CHECK (public.is_short_id(transaction_id)),
    CONSTRAINT categorize_decisions_budget_id_short_id CHECK (public.is_short_id(budget_id)),
    CONSTRAINT categorize_decisions_category_id_short_id CHECK (public.is_short_id(category_id)),
    CONSTRAINT categorize_decisions_user_id_short_id CHECK (public.is_short_id(user_id)),
    CONSTRAINT categorize_decisions_transfer_account_id_short_id CHECK (public.is_short_id(transfer_account_id))
);
CREATE INDEX categorize_decisions_budget_idx ON public.categorize_decisions (budget_id);
CREATE CONSTRAINT TRIGGER budget_revision_bump AFTER INSERT OR DELETE OR UPDATE ON public.categorize_decisions DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.budget_revision_bump();

CREATE TABLE public.categorize_transfer_refusals (
    transaction_id text COLLATE "C" NOT NULL,
    budget_id text COLLATE "C" NOT NULL,
    transfer_account_id text COLLATE "C" NOT NULL,
    user_id text COLLATE "C",
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT categorize_transfer_refusals_pkey PRIMARY KEY (transaction_id, transfer_account_id),
    CONSTRAINT categorize_transfer_refusals_budget_id_fkey FOREIGN KEY (budget_id) REFERENCES public.budgets(id) ON DELETE CASCADE,
    CONSTRAINT categorize_transfer_refusals_transaction_id_fkey FOREIGN KEY (transaction_id) REFERENCES public.transactions(id) ON DELETE CASCADE,
    CONSTRAINT categorize_transfer_refusals_transfer_account_id_fkey FOREIGN KEY (transfer_account_id) REFERENCES public.accounts(id) ON DELETE CASCADE,
    CONSTRAINT categorize_transfer_refusals_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE SET NULL,
    CONSTRAINT categorize_transfer_refusals_transaction_id_short_id CHECK (public.is_short_id(transaction_id)),
    CONSTRAINT categorize_transfer_refusals_budget_id_short_id CHECK (public.is_short_id(budget_id)),
    CONSTRAINT categorize_transfer_refusals_transfer_account_id_short_id CHECK (public.is_short_id(transfer_account_id)),
    CONSTRAINT categorize_transfer_refusals_user_id_short_id CHECK (public.is_short_id(user_id))
);
CREATE INDEX categorize_transfer_refusals_budget_idx ON public.categorize_transfer_refusals (budget_id);

CREATE TABLE public.category_suggestions (
    transaction_id text COLLATE "C" NOT NULL,
    budget_id text COLLATE "C" NOT NULL,
    rank smallint NOT NULL,
    category_id text COLLATE "C",
    confidence real NOT NULL,
    reason text,
    source text NOT NULL,
    provider text,
    model text,
    status text DEFAULT 'pending'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    input_fingerprint text,
    transfer_account_id text COLLATE "C",
    CONSTRAINT category_suggestions_pkey PRIMARY KEY (transaction_id, rank),
    CONSTRAINT category_suggestions_budget_id_fkey FOREIGN KEY (budget_id) REFERENCES public.budgets(id) ON DELETE CASCADE,
    CONSTRAINT category_suggestions_category_id_fkey FOREIGN KEY (category_id) REFERENCES public.categories(id) ON DELETE CASCADE,
    CONSTRAINT category_suggestions_transaction_id_fkey FOREIGN KEY (transaction_id) REFERENCES public.transactions(id) ON DELETE CASCADE,
    CONSTRAINT category_suggestions_transfer_account_id_fkey FOREIGN KEY (transfer_account_id) REFERENCES public.accounts(id) ON DELETE CASCADE,
    CONSTRAINT category_suggestions_confidence_check CHECK (((confidence >= (0)::double precision) AND (confidence <= (1)::double precision))),
    CONSTRAINT category_suggestions_one_target CHECK (((category_id IS NOT NULL) OR (transfer_account_id IS NOT NULL))),
    CONSTRAINT category_suggestions_rank_check CHECK (((rank >= 1) AND (rank <= 3))),
    CONSTRAINT category_suggestions_transaction_id_short_id CHECK (public.is_short_id(transaction_id)),
    CONSTRAINT category_suggestions_budget_id_short_id CHECK (public.is_short_id(budget_id)),
    CONSTRAINT category_suggestions_category_id_short_id CHECK (public.is_short_id(category_id)),
    CONSTRAINT category_suggestions_transfer_account_id_short_id CHECK (public.is_short_id(transfer_account_id))
);
CREATE INDEX category_suggestions_budget_status_idx ON public.category_suggestions (budget_id, status);
CREATE INDEX category_suggestions_category_idx ON public.category_suggestions (category_id);
CREATE INDEX category_suggestions_transfer_idx ON public.category_suggestions (budget_id, transfer_account_id) WHERE (transfer_account_id IS NOT NULL);

CREATE TABLE public.connection_transactions (
    transaction_id text COLLATE "C" NOT NULL,
    provider text NOT NULL,
    external_transaction_id text NOT NULL,
    last_synced_payload jsonb DEFAULT '{}'::jsonb NOT NULL,
    blocked boolean DEFAULT false NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    raw_payload jsonb,
    raw_received_at timestamp with time zone,
    budget_id text COLLATE "C" NOT NULL,
    bank_text text,
    CONSTRAINT connection_transactions_pkey PRIMARY KEY (transaction_id),
    CONSTRAINT connection_transactions_transaction_id_fkey FOREIGN KEY (transaction_id) REFERENCES public.transactions(id) ON DELETE CASCADE,
    CONSTRAINT connection_transactions_transaction_id_short_id CHECK (public.is_short_id(transaction_id)),
    CONSTRAINT connection_transactions_budget_id_short_id CHECK (public.is_short_id(budget_id))
);
CREATE UNIQUE INDEX connection_transactions_budget_key ON public.connection_transactions (budget_id, provider, external_transaction_id);

CREATE TABLE public.rename_rule_apply_rows (
    apply_id text COLLATE "C" NOT NULL,
    transaction_id text COLLATE "C" NOT NULL,
    budget_id text COLLATE "C" NOT NULL,
    previous_payee_id text COLLATE "C",
    payee_id text COLLATE "C",
    previous_hint_account_id text COLLATE "C",
    hint_account_id text COLLATE "C",
    CONSTRAINT rename_rule_apply_rows_pkey PRIMARY KEY (apply_id, transaction_id),
    CONSTRAINT rename_rule_apply_rows_apply_id_fkey FOREIGN KEY (apply_id) REFERENCES public.rename_rule_applies(id) ON DELETE CASCADE,
    CONSTRAINT rename_rule_apply_rows_transaction_id_fkey FOREIGN KEY (transaction_id) REFERENCES public.transactions(id) ON DELETE CASCADE,
    CONSTRAINT rename_rule_apply_rows_apply_id_short_id CHECK (public.is_short_id(apply_id)),
    CONSTRAINT rename_rule_apply_rows_transaction_id_short_id CHECK (public.is_short_id(transaction_id)),
    CONSTRAINT rename_rule_apply_rows_budget_id_short_id CHECK (public.is_short_id(budget_id)),
    CONSTRAINT rename_rule_apply_rows_previous_payee_id_short_id CHECK (public.is_short_id(previous_payee_id)),
    CONSTRAINT rename_rule_apply_rows_payee_id_short_id CHECK (public.is_short_id(payee_id)),
    CONSTRAINT rename_rule_apply_rows_previous_hint_account_id_short_id CHECK (public.is_short_id(previous_hint_account_id)),
    CONSTRAINT rename_rule_apply_rows_hint_account_id_short_id CHECK (public.is_short_id(hint_account_id))
);
CREATE INDEX rename_rule_apply_rows_transaction_idx ON public.rename_rule_apply_rows (transaction_id);

CREATE TABLE public.subtransactions (
    id text COLLATE "C" DEFAULT public.gen_short_id() NOT NULL,
    budget_id text COLLATE "C" NOT NULL,
    transaction_id text COLLATE "C" NOT NULL,
    amount bigint NOT NULL,
    memo text,
    payee_id text COLLATE "C",
    category_id text COLLATE "C",
    transfer_account_id text COLLATE "C",
    transfer_transaction_id text COLLATE "C",
    deleted boolean DEFAULT false NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT subtransactions_pkey PRIMARY KEY (id),
    CONSTRAINT subtransactions_budget_id_fkey FOREIGN KEY (budget_id) REFERENCES public.budgets(id) ON DELETE CASCADE,
    CONSTRAINT subtransactions_category_id_fkey FOREIGN KEY (category_id) REFERENCES public.categories(id) ON DELETE SET NULL,
    CONSTRAINT subtransactions_payee_id_fkey FOREIGN KEY (payee_id) REFERENCES public.payees(id) ON DELETE SET NULL,
    CONSTRAINT subtransactions_transaction_id_fkey FOREIGN KEY (transaction_id) REFERENCES public.transactions(id) ON DELETE CASCADE,
    CONSTRAINT subtransactions_id_short_id CHECK (public.is_short_id(id)),
    CONSTRAINT subtransactions_budget_id_short_id CHECK (public.is_short_id(budget_id)),
    CONSTRAINT subtransactions_transaction_id_short_id CHECK (public.is_short_id(transaction_id)),
    CONSTRAINT subtransactions_payee_id_short_id CHECK (public.is_short_id(payee_id)),
    CONSTRAINT subtransactions_category_id_short_id CHECK (public.is_short_id(category_id)),
    CONSTRAINT subtransactions_transfer_account_id_short_id CHECK (public.is_short_id(transfer_account_id)),
    CONSTRAINT subtransactions_transfer_transaction_id_short_id CHECK (public.is_short_id(transfer_transaction_id))
);
CREATE INDEX subtransactions_budget_idx ON public.subtransactions (budget_id);
CREATE INDEX subtransactions_txn_idx ON public.subtransactions (transaction_id);
CREATE CONSTRAINT TRIGGER budget_revision_bump AFTER INSERT OR DELETE OR UPDATE ON public.subtransactions DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.budget_revision_bump();

-- ---- foreign keys between tables that reference each other -----------------
ALTER TABLE public.accounts ADD CONSTRAINT accounts_transfer_payee_id_fkey FOREIGN KEY (transfer_payee_id) REFERENCES public.payees(id) ON DELETE SET NULL;
