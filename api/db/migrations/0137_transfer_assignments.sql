-- 0137 · Transfer assignments (budget-dldp). Additive only.
--   transfer_assignments: one record per "assign these rows to this account as transfers" step (the Transfers tab's
--     source card, the register popover): the account, the renaming rule it remembered on that account's transfer
--     payee and whether this step created it. Undo reads only this record. undone_at: taken back (once).
--   transfer_assignment_rows: the rows it linked, with the "not a transfer" mark and import hint each had before, so an
--     undo gives them back.
create table if not exists public.transfer_assignments (
  id           uuid primary key default gen_random_uuid(),
  budget_id    uuid not null references public.budgets(id) on delete cascade,
  account_id   uuid not null references public.accounts(id) on delete cascade,
  rule_id      uuid,
  rule_created boolean not null default false,
  created_at   timestamptz not null default now(),
  undone_at    timestamptz
);
create index if not exists transfer_assignments_budget_idx on public.transfer_assignments (budget_id, created_at desc);

create table if not exists public.transfer_assignment_rows (
  assignment_id        uuid not null references public.transfer_assignments(id) on delete cascade,
  transaction_id       uuid not null references public.transactions(id) on delete cascade,
  budget_id            uuid not null,
  prev_mark            text,
  prev_hint_account_id uuid,
  primary key (assignment_id, transaction_id)
);
create index if not exists transfer_assignment_rows_transaction_idx on public.transfer_assignment_rows (transaction_id);
