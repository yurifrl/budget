-- 0135 · Account label (plan filtering by account).
--   A category or a category group may be tagged with one account of the same
--   budget, the way a category may carry one person (0028). It is a plan label
--   only — no money moves — and NULL is the default, so existing data is
--   unchanged.
--
--   The label is the row's OWN: a category with no label of its own is
--   labelled through its group (the read side returns both labels and the
--   client resolves the effective one). So relabelling a group never
--   overwrites an individually labelled category, and no cascade is needed.
--
--   Cross-budget safety: the API re-scopes the account by budget_id in SQL
--   (another budget's account is a 404), the way it re-scopes categories.
--   The FK is `on delete set null` for hard deletes (a full restore wipes
--   accounts). Deleting an account soft-deletes it instead, so the API clears
--   the labels that named it in the same transaction — a label on a deleted
--   account could not be resolved by the client (the account is unlisted).
alter table public.categories
  add column if not exists account_id uuid references public.accounts(id) on delete set null;

alter table public.category_groups
  add column if not exists account_id uuid references public.accounts(id) on delete set null;

create index if not exists categories_account_idx on public.categories(account_id);
create index if not exists category_groups_account_idx on public.category_groups(account_id);
