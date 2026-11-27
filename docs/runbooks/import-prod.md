# Import one production budget into the local dev database

Copies one production budget (accounts, plan, register, targets, notes, payees
and rules, members, connections) plus the users it references into the local
dev database, so real numbers can be debugged locally.

Production is **read-only**: the importer reads it through the deployed HTTP
API with the stored CLI credential. It never opens a database connection to
production, never reads 1Password, and never writes to production.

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
own budgets). `--dry-run` fetches the snapshot, prints the plan and the account
balances, and writes nothing.

## What it prints

1. Production account balances (cleared + uncleared, milliunits as BRL).
2. Local balances after the copy, recomputed from the copied transactions.
3. Per-table counts: production (rows the API served) versus local before/after.
4. The tables that changed. On a second run this list must be empty — the
   copy is idempotent: one transaction deletes every row it owns (scoped to the
   budget id, and to the plan's user ids and connections) child-first, then
   inserts the plan parent-first.
5. Rows and fields the API cannot serve (`GAP_TABLES` in
   `api/scripts/import-prod/index.ts`), so you know what the copy lacks.

## What the copy does not contain

The deployed API filters `deleted = false` on every read and never projects
provider-internal columns, so soft-deleted rows (tombstones), raw imported bank
rows (`connection_transactions`), provider sync events, the transfer-matcher
state and the categorize engine state are absent. The full list is printed at
the end of every run and lives in `GAP_TABLES`.

Closing those gaps needs a second source (a read-replica dump). The read side
is a single module (`source.ts` → `ProdSnapshot`), so such a source can be
added there without touching the mapping or the sink.

## Local database

`DATABASE_URL` defaults to `postgres://postgres:postgres@127.0.0.1:55432/budgetnew_dev`
(the compose Postgres). Note that on a machine where another project already
holds host port 55432, reach the budget container directly instead — its VM
address works and keeps the database name:

```
DATABASE_URL=postgres://postgres:postgres@192.168.65.2:5432/budgetnew_dev \
  bun scripts/import-prod/index.ts --budget Casa
```

The importer writes the budget's own id, so the copy appears as the same
budget in the local API's `budget_list`, separate from the seed budgets.
