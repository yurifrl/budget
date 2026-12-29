-- 0020 · Work the worker does once per database and then never again (budget-x3nm). A row says it is done; the names are in the
-- code that does the work.
CREATE TABLE public.one_time_jobs (
    name text PRIMARY KEY,
    finished_at timestamp with time zone DEFAULT now() NOT NULL,
    result jsonb NOT NULL
);
