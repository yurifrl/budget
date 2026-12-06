-- 0136 · The shared sign-in tables follow public.users' owner.
--   The database is shared with syscd and food-tracker. Each app connects as
--   its own role, and all of them are members of the role that owns
--   public.users (in production: `syscd`), which is how they reach each
--   other's tables. A table one app CREATES is owned by that app's own role
--   instead, so the other apps cannot read it.
--
--   0102 and 0103 created three tables every app's sign-in reads (the session
--   rule joins user_passwords on every request). Whichever app booted first
--   owns them; in production that was this one, and food-tracker's API answers
--   500 with "permission denied for table user_passwords" on every sign-in.
--
--   Hand each of the three to the owner of public.users. Only a table the
--   current role owns is moved (nobody else may alter it), so this is a no-op
--   where one role owns everything (dev, tests, CI), where a superuser already
--   fixed it by hand, and on every re-run.
do $$
declare
  shared_owner name := (select tableowner from pg_tables where schemaname = 'public' and tablename = 'users');
  t text;
begin
  foreach t in array array['user_passwords', 'auth_login_throttle', 'feature_overrides'] loop
    if exists (
      select 1 from pg_tables
       where schemaname = 'public' and tablename = t
         and tableowner = current_user and tableowner <> shared_owner
    ) then
      execute format('alter table public.%I owner to %I', t, shared_owner);
    end if;
  end loop;
end $$;
