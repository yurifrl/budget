# Import one production budget into the local dev database

Copies one production budget (accounts, plan, register, targets, notes, payees
and rules, members, connections and their imported bank rows) plus the users it
references into the local dev database, so real numbers can be debugged locally
with the app's own engine. It works only against a source on the short-id
schema (`0001_baseline.sql`); a database from before it, with uuid ids, cannot be
copied.

Two sources, one command:

|source|where it reads|what it can see|
|---|---|---|
|`--source http` (default)|the deployed API, GET operations only, with the stored CLI credential|everything the API serves — which means `deleted = false`, so soft-deleted rows and the engine state behind them are invisible|
|`--source replica`|production's **read-only** PostgreSQL replica, one plain-SQL session|the complete budget: deleted rows, both sides of the transfer matcher, the categorize engine state, bank rows with their provider detail|

Production is **read-only** either way: the HTTP source never opens a database
connection to production, and the replica source opens a `READ ONLY`,
`REPEATABLE READ` transaction whose read-only flag is asserted back from the
server. Neither reads 1Password, runs `kubectl`, or writes to production.

## Source 1: the API

```
cd api && bun run cli login          # once per machine
task import:prod -- --budget Casa    # id or name; --dry-run to plan only
```

Direct form, when you want to pin the URLs:

```
cd api
BUDGET_API_URL=https://budget-api.syscd.live \
DATABASE_URL=postgres://postgres:postgres@127.0.0.1:55432/budgetnew_dev \
bun scripts/import-prod/index.ts --budget Casa
```

`--budget` takes a budget id or an exact name from `budget_list` (the caller's
own budgets). A seeded local budget can share a name, so prefer the id when the
names collide. `--dry-run` fetches the snapshot, prints the plan and the account
balances, and writes nothing.

## Source 2: the read-only replica (complete copy)

The API copy cannot contain production's soft-deleted rows (every read filters
`deleted = false`), so a live row that still points at a deleted category keeps
its amount but loses `category_id`, an assignment whose category is deleted is
dropped, the transfer matcher's decisions and the categorize engine state are
absent. The replica source reads the database itself and copies all of it.

Owner-approved 2026-11-27: **replica only**, and the password lives in a file on
this Mac that only this command reads.

### 1. Open the port-forward

The replica's service name lives in the cluster, not in this repo — list it
first, then forward it to a local port:

```
kubectl -n <budget namespace> get svc | grep -i replica
kubectl -n <budget namespace> port-forward svc/<replica service> 5433:5432
```

### 2. Put the password in its file (once per machine)

```
install -m 600 /dev/null ~/.config/budget/prod-replica-password
printf '%s' '<password>' > ~/.config/budget/prod-replica-password
```

`PROD_REPLICA_PASSWORD_FILE` points at a different file. A password already
inside `PROD_REPLICA_URL` wins and the file is then never read.

### 3. Run the import

```
cd api
PROD_REPLICA_URL=postgres://<user>@127.0.0.1:5433/<database> \
DATABASE_URL=postgres://postgres:postgres@127.0.0.1:55432/budgetnew_dev \
bun scripts/import-prod/index.ts --source replica --budget Casa
```

Through task, which passes the shell's `PROD_REPLICA_URL` straight through:

```
task import:prod -- --source replica --budget Casa
```

### 4. Close the port-forward and drop the variable

Ctrl-C the `port-forward`, then `unset PROD_REPLICA_URL`.

### Flags

|flag|meaning|
|---|---|
|`--source replica`|read the replica instead of the API (`--source http` is the default)|
|`--budget <id or name>`|a live budget name, or its id when two budgets share a name|
|`--dry-run`|read the snapshot, print the plan and the numbers, write nothing locally|
|`--allow-primary`|accept a server that is not in recovery (`pg_is_in_recovery()` is false). Only for a replica turned into a primary, or for a test database|
|`--allow-remote-host`|send the password to a host that is not loopback. Use it when the replica is reachable only by its service IP, never to "make it work"|

### What it copies

39 tables, each scoped to the one budget (the run prints this list with the exact
`where` it ran):

- **by `budget_id`** (35 tables): `budget_members`, `accounts`, `category_groups`,
  `category_bundles`, `categories`, `payees`, `payee_renaming_rules`,
  `payee_locations`, `txn_repeat_rules`, `scheduled_transactions`,
  `transactions`, `subtransactions`, `scheduled_subtransactions`,
  `connection_transactions`, `account_identities`, `statement_rows`,
  `transaction_other_parties`, `pluggy_transactions`, `pluggy_card_transactions`,
  `pluggy_transaction_parties`, `transfer_links`, `transfer_marks`,
  `transfer_hints`, `transfer_payee_former_names`, `category_targets`,
  `assignments`, `month_notes`, `category_notes`, `rename_rule_applies`,
  `rename_rule_apply_rows`, `categorize_settings`, `categorize_attempts`,
  `categorize_decisions`, `categorize_transfer_refusals`,
  `category_suggestions`
- **by id**: `budgets` itself.
- **by the budget's accounts** (`account_id`): `connection_account_backfill`.
- **by the budget's renaming rules** (`rule_id`): `rename_rule_conversions`, without
  the expressions production keeps of removed rules.
- **by the budget's accounts' connections** (`id`): `connections`.
- **by the ids its columns reference**: `users` — the people the copied rows
  point at, read after everything else.

Every copied table has an explicit column list in `scripts/import-prod/allowlist.ts`
(`columns`), and nothing else is read: a column the contract does not name fails
the run on either side, so a migration cannot silently fall out of the copy.
Values are copied as they are, including `deleted = true` and every engine
column: `transaction_id`/`amount` of the matcher's refusals,
`input_fingerprint` and `hour_calls` of the categorize attempts, the
columns of what the bank sent, the `seq` identity of `payee_renaming_rules`.

The bank JSON (`raw_payload`, `last_synced_payload`) is copied next to the
columns that hold its values until it is deleted (budget-wsl8): renaming rules
that are or were an old expression are judged on it. The expression of a rule
converted into a field rule is in `rename_rule_conversions`, so a copy judges it as
production does. The HTTP source takes it from the payees answer (`old_condition`);
it has no row counts, and no reason for a rule that could not be converted, which the
local worker decides again. The same rules read `transactions.metadata`, the parsed
line of a file. The replica copies it; the HTTP source, which cannot read it, builds it
again from the file fields the API gives. Those have every value a converted rule can
read, but not the file's own cells (`.columns`), which an unconverted rule may name.

The copy also forgets that the local backfill of the bank columns was done for the
budget (`one_time_jobs`): the local worker goes over its rows again, 15 minutes
after its next start.

Five more columns are not carried as production has them, and the contract says so:
`budget_members.added_at` and `categorize_attempts.last_run_id` are left to the
local default (`added_at`: the copy adds a member row for this machine's dev
user, which has no production member-since date, so no row carries one;
`last_run_id`: it references `jobs.job_runs`, which the local database does not
have); `connections.next_poll_at` / `poll_failures` stay at their default too;
and `connections.status` / `status_message` / `paused_from` and `users.role` are
written by the copy itself — see below.

### What it never copies, and why

The run prints the same list. Nothing outside the allowlist is read from
production at all — a table added by a later migration fails the import until it
is classified.

|table|reason|
|---|---|
|`connection_credentials`|secrets: bank access tokens and the key they are sealed with stay in production; the local copy cannot sync, which is the point|
|`jev_keys`|secrets: the Jev (AI) API key belongs to the user, not the budget|
|`user_passwords`, `user_profile`, `user_avatars`, `log_entry`|the copied people's own data; the local app signs in as its dev user|
|`app_settings`, `feature_overrides`, `auth_login_throttle`, `oauth_clients`, `oauth_codes`, `oauth_grants`, `oauth_refresh_tokens`|app-wide / auth platform state, not budget data|
|`connection_events`|provider webhook dedupe ledger with 30-day retention; a local row would only suppress a webhook this machine never receives|
|`categorize_run_progress`|`run_id` is `NOT NULL` and references `jobs.job_runs`; the local database has no such run|
|`channels`, `videos`, `seen`, `poll_state`, `food_catalog`, `food_catalog_source_state`, `food_portion`|the other apps that share this database (ourtube, health)|
|`schema_migrations`|infra: the local migration ledger, owned by the local API|

### The safety checks

All of them are printed by the run, and each one aborts before the local write:

- **read-only session** — `BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY`, then
  `SHOW transaction_read_only` asserted `on`, and
  `default_transaction_read_only=on` on the connection so a query outside the
  transaction cannot write either.
- **no URL can relax it** — pg is handed a config object built from the resolved
  fields, never the connection string: pg would otherwise merge the URL's query
  over the config it is given, so `?options=-c default_transaction_read_only=off`
  would replace the session's options. A replica URL whose query carries anything
  but `?sslmode=` is refused, and so is a `DATABASE_URL` that does.
- **it is a replica** — `pg_is_in_recovery()` must be true, unless
  `--allow-primary`.
- **the password is a file, not argv** — from `PROD_REPLICA_PASSWORD_FILE` /
  `~/.config/budget/prod-replica-password`, never from the command line; the
  report names where it came from and every error message is scrubbed of it.
- **no password to a host nobody named** — anything but loopback needs
  `--allow-remote-host`.
- **`statement_timeout`** (60 s) on the session, so a stale port-forward cannot
  hang the import.
- **the production session closes before the local write starts** — the two
  databases are never read and written in one transaction.
- **the write target is checked before a connection is opened** — `DATABASE_URL`
  must be a `budgetnew_*` database (case-sensitive) on this machine's loopback or
  on the container VM (`192.168.65.2`), and it must not be the replica itself
  (same server and database as `PROD_REPLICA_URL`). Both sources go through this
  check. It judges the server pg will actually dial: the string is resolved with
  `pg-connection-string` (the same parser pg uses), so a `?host=` / `?port=`
  override, a `PGHOST`/`PGPORT`/`PGDATABASE` fallback and a unix-socket host are
  all seen, and a socket is refused outright.
- **the replica credential stays on this machine the same way** — the loopback
  rule for `PROD_REPLICA_URL` is judged on the same resolved host, so
  `postgres://…@127.0.0.1/db?host=prod` is refused like any other remote host.
- **the local schema matches the copy contract**, both ways: a local column the
  contract does not name (it would be silently dropped) and a contract column
  the local database lacks (it would fail mid-insert) are refused before the
  read.
- **the allowlist classifies every local `public` table**, in both directions
  (a local table nobody classified, an allowlist entry the schema lost).
- **a person matched by e-mail** — a production user whose e-mail is already a
  local user is remapped to that local id; a `google_sub` already taken by a
  different local user aborts before the first delete. A copied user that
  another local budget still references aborts the same way.
- **the whole write is one transaction**, and afterwards every table's row count,
  every account balance and every row cell is compared with the snapshot — the
  cell diff matches rows on each table's primary key and names the columns that
  differ.

### What protects the local copy

`replaceBudget` deletes only what the import owns (the budget id, the plan's user
ids, the plan's connections) and inserts it again in one transaction, so a second
run changes nothing — the report's "tables whose content changed" line must read
`0`. Unlike the HTTP plan, the replica plan carries every reference it writes, so
nothing is pruned, and the comparison afterwards is cell-for-cell rather than
counts-and-balances.

Production's `budgets.revision` is written from the snapshot and then restored
the same way on every run; it is excluded from the fingerprint because any write
in production bumps it, so on a shared `budgetnew_dev` another process moving it
would look like our rewrite.

## What it prints

1. Where the copy came from (API or replica host/database, the session's
   isolation and read-only mode, the password's source) and the budget.
2. Per-table counts: production versus local after.
3. Per-account balance, production versus local stored, plus the sum of the
   account's own transactions when it differs from the stored balance.
4. The tables whose content changed. On a second run this list must be empty —
   the copy is idempotent: one transaction deletes only the tables the plan
   carries rows for (scoped to the budget id, and to the plan's user ids and
   connections) child-first, then inserts the plan parent-first, so an HTTP run
   never wipes the replica-only engine state and vice versa. Content means every
   copied column except `budgets.revision`: that is a cache-bust counter any
   write bumps, so on a shared `budgetnew_dev` another process raising it would
   look like our rewrite. The importer still restores production's revision on
   every run.
5. HTTP source only: references that had to be cut because their target row is
   soft-deleted (see below), per table and column; and `GAP_TABLES`: what the
   copy cannot contain, and why.
6. Replica source only: the copy allowlist (each table with the `where` it ran),
   the skipped tables with their reasons, the safety checks performed, the users
   remapped to a local id, and the result of the cell-for-cell comparison of
   every copied table (rows matched on the table's primary key, differing
   columns named).

## Bank connections are copied dark (both sources)

Both sources copy `connections` and the bank rows — the replica's rows verbatim,
the API's from what it serves — but never production's live bank *link*: a local
`connected` row would be swept and synced by this machine's worker, which writes
accounts and transactions with local ids. So the plan writes the offline state,
whatever production says (in the replica's case `status`, `status_message` and
`paused_from` are contract columns the copy owns, and `next_poll_at` /
`poll_failures` are not copied at all, so nothing is due):

|column|value|
|---|---|
|`status`|`disconnected` — never in the sweep's selection, and every sync path returns `skipped`|
|`status_message`|`Imported from production: bank sync is disabled in this local copy`|
|`paused_from`|`null`|

Confirm after a run (the sweep's own predicate):

```
SELECT count(*) FROM connections WHERE environment IS DISTINCT FROM 'sandbox'
  AND (status IN ('connected','paused')
       OR (status = 'error' AND key_source = 'own')
       OR (status = 'quota_exhausted' AND (next_poll_at IS NULL OR next_poll_at <= now())));
-- 0
```

Do not use `paused`: the sweep selects it and the API resumes it on read when
the shared key is available.

The imported bank rows themselves (`connection_transactions`) ARE copied by both
sources: one `budget_transactions_get` per bank-imported transaction in the HTTP
source, and the table's own rows (with `raw_payload`) verbatim in the replica
source, so the register's derived not-yet-billed installments are recomputed
locally instead of being absent.

## The copy opens for the local user

With auth off, every local request resolves to `dev@localhost`. Both sources find
that row in the local database and add it to `budget_members`, so the copy is
visible without touching the owner or production's members. When the local
database has no such user, the importer reports it and adds nobody.

## What the HTTP copy cannot contain

Every read filters `deleted = false`, so production's soft-deleted rows cannot
be enumerated at all. The live rows that point at them are copied, and the
pointer is cut: a live transaction pointing at a soft-deleted category keeps its
amount but loses `category_id`; an assignment whose category is soft-deleted is
dropped. A deleted category that live rows still point at is exactly the shape
of the plan bug this copy reproduces, so state that plainly when reporting on a
copy — and use `--source replica` when the deleted rows themselves matter.

Also absent: `connection_transactions` of soft-deleted transactions, provider
sync events, the transfer-matcher state, the categorize engine state, the
rename-rule apply audit, `payee_locations`, and the columns the switcher query
omits (`budgets.date_format`, `currency_format`, `last_modified_on`). The run
prints the authoritative list.

That is why the replica source exists (above): every gap in that list is a table
the replica reads. Use `--source replica` when the numbers depend on deleted rows
or engine state; the API source stays for machines with no cluster access.

## Checking the numbers with the app's engine

`client/scripts/verify-import.ts` loads the rows the screens load, assembles the
`Budget` and runs `computeBudgetMonth`, so the figures are the app's, not a
re-implementation. It is read-only and needs a running API.

```
# local copy (auth off)
cd api && DATABASE_URL=postgres://postgres:postgres@192.168.65.2:5432/budgetnew_dev \
  AUTH_DISABLED_OK=1 SESSION_SECRET=local-dev-session-secret-32-chars \
  bun src/index.ts

task verify:import -- --budget b35979ff-cce2-4226-9d70-bfc8b45bf1ec --month 202611
```

It prints Ready to Assign, the sum of category available (envelopes), the card
payment envelopes, the on-budget account balances and the derived upcoming
installments, then whether `Ready to Assign + envelopes` equals the account
balances. Against production, pass a bearer token in `BUDGET_API_TOKEN` and
`--api https://budget-api.syscd.live` (GET only).

## Local database

`DATABASE_URL` defaults to `postgres://postgres:postgres@127.0.0.1:55432/budgetnew_dev`
(the compose Postgres). On a machine where another project already holds host
port 55432, reach the budget container directly instead — its VM address works
and keeps the database name:

```
DATABASE_URL=postgres://postgres:postgres@192.168.65.2:5432/budgetnew_dev \
  bun scripts/import-prod/index.ts --budget Casa
```

The importer writes the budget's own id, so the copy appears as the same budget
in the local API's `budget_list`, separate from the seed budgets.

Append `--source replica` to either direct form to read the replica; the
`DATABASE_URL` side is the same database.
