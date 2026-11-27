# Import one production budget into the local dev database

Copies one production budget (accounts, plan, register, targets, notes, payees
and rules, members, connections and their imported bank rows) plus the users it
references into the local dev database, so real numbers can be debugged locally
with the app's own engine.

Production is **read-only**: the importer reads it through the deployed HTTP API
with the stored CLI credential, GET operations only. It never opens a database
connection to production, never runs `kubectl`, never reads 1Password, and never
writes to production.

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

## What it prints

1. Per-table counts: production (rows the API served) versus local after.
2. Per-account balance, production versus local stored, plus the sum of the
   account's own transactions when it differs from the stored balance.
3. The tables whose content changed. On a second run this list must be empty —
   the copy is idempotent: one transaction deletes every row it owns (scoped to
   the budget id, and to the plan's user ids and connections) child-first, then
   inserts the plan parent-first. Content means every column the API serves
   except `budgets.revision`: that is a cache-bust counter any write bumps, so on
   a shared `budgetnew_dev` another process raising it would look like our
   rewrite. The importer still restores production's revision on every run.
4. References that had to be cut because their target row is soft-deleted
   (see below), per table and column.
5. `GAP_TABLES`: what the copy cannot contain, and why.

## Bank connections are copied dark

Production's connections are `connected` with the shared provider keys, but a
local `connected` row would be swept and synced (a sync writes accounts and
transactions locally with local ids). Written disabled, whatever production
says:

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

The imported bank rows themselves (`connection_transactions`) ARE copied, one
`budget_transactions_get` per bank-imported transaction: the detail read serves
the provider's record, so the register's derived not-yet-billed installments are
recomputed locally instead of being absent.

## The copy opens for the local user

With auth off, every local request resolves to `dev@localhost`. The importer
finds that row in the local database and adds it to `budget_members`, so the
copy is visible without touching the owner or production's members. When the
local database has no such user, the importer reports it and adds nobody.

## What the copy cannot contain

Every read filters `deleted = false`, so production's soft-deleted rows cannot
be enumerated at all. The live rows that point at them are copied, and the
pointer is cut: a live transaction pointing at a soft-deleted category keeps its
amount but loses `category_id`; an assignment whose category is soft-deleted is
dropped. Those cases need a data source the deployed API does not offer — and a
deleted category that live rows still point at is exactly the shape of the plan
bug this copy reproduces, so state that plainly when reporting on a copy.

Also absent: `connection_transactions` of soft-deleted transactions, provider
sync events, the transfer-matcher state, the categorize engine state, the
rename-rule apply audit, `payee_locations`, and the columns the switcher query
omits (`budgets.date_format`, `currency_format`, `last_modified_on`). The run
prints the authoritative list.

Closing those gaps needs a second source (a read-replica dump). The read side is
a single module (`source.ts` → `ProdSnapshot`), so such a source can be added
there without touching the mapping or the sink.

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
