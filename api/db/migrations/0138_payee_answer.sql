-- 0138 · The payee answer (budget-oe8f). Additive.
--   A payee has at most ONE standing answer, in the two columns that already exist:
--   `default_category_id` IS the category answer, `transfer_rule = 'account'` IS the
--   transfer answer and `transfer_rule_account_id` is only where a missing other side
--   would be created. `categorization_mode` stops being read as a mode (it is still
--   written, so released iOS builds keep reading 'fixed' / 'never').
--
--   The step ledger of 0137 takes a second kind of step. `transfer_assignments` gains
--   `payee_id` (whose answer this step applied) and `category_id` (a category step's
--   category); `account_id` becomes nullable because a category step has no account.
--   `transfer_assignment_rows` gains `prev_category_id`, what undo puts back.
--
-- Nothing is dropped and nothing is renamed: an api pod of the previous release keeps
-- working against this schema.
alter table public.transfer_assignments
  add column if not exists payee_id uuid references public.payees(id) on delete cascade,
  add column if not exists category_id uuid references public.categories(id) on delete set null;
alter table public.transfer_assignments alter column account_id drop not null;

alter table public.transfer_assignment_rows
  add column if not exists prev_category_id uuid;

create index if not exists transfer_assignments_payee_idx
  on public.transfer_assignments (budget_id, payee_id)
  where payee_id is not null;

-- The stored shape of a transfer answer is `transfer_rule = 'account'`, with
-- `transfer_rule_account_id` as its OPTIONAL default account (budget-oe8f §17.1). So the
-- old `auto` ("a transfer, find the account") becomes an answer with no default account,
-- and `never` / `off` (a suppression of suggestions, never an answer) becomes no answer.
update public.payees set transfer_rule = 'account' where transfer_rule = 'auto';
update public.payees
   set transfer_rule = null, transfer_rule_account_id = null
 where transfer_rule is not null and transfer_rule <> 'account';
alter table public.payees drop column if exists categorization_mode;
