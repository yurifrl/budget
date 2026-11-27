# Every import, run twice (budget-9ekv)

Run any of the four imports twice with the same input and you get no second copy of
anything: bank sync (and its full `reimport`), the statement/CSV import (Contabilizei,
Nubank, Itaú, YNAB file, generic CSV — they all go through `POST /transactions/bulk`),
the backup restore and the production import. Each one either recognises the rows it
already has (bank sync, statement import) or replaces the whole set it owns (restore,
prod import), and each now has a test that runs it twice and counts rows. **One thing to
avoid:** deleting an imported row in the register and then importing the same file again
— the deleted row comes back, because the statement import only looks at live rows when
it dedupes. Bank sync does not do that (it remembers what it imported, deleted or not).
That is the only case this audit found where a second run adds a row; it changes what the
app does for you, so it is documented here and filed as a task instead of being changed
in this one.

## The paths, their keys and the verdict

| import | entry point | what makes two runs one | verdict |
|---|---|---|---|
| Bank sync | `connections.sync` / `connections.reimport` (worker, `api/src/connections/sync.ts`) | `transactions.import_id = '<provider>:<external txn id>'` plus the `connection_transactions` shadow row, unique per (budget, provider, external id); a row already shadowed is skipped as `duplicates` | **idempotent** |
| Statement / CSV import | `POST /transactions/bulk` (`api/src/budget/routes/transactions.ts`) | generated `YNAB:<milliunits>:<date>:<payee id>:<occurrence>` (or the file's own `import_id`), unique per account among live rows, **and** the stored statement text compared at the same (amount, date) under any key | **idempotent** (live rows only, see below) |
| Backup restore | `POST /budgets/restore` (`api/src/budget/routes/budget-restore.ts`) | it is a replace: the chosen sections are wiped and rebuilt from the payload, in one transaction | **idempotent** in content |
| Prod import | `task import:prod` (`api/scripts/import-prod/`) | it is a replace: every row the import owns (the budget, the plan's users, its connections) is deleted child-first, then inserted parent-first | **idempotent**, now covered by a test (below) |
| Repeat-rule generation | `generateBudgetOccurrences` (`api/src/budget/domain/repeat-generation.ts`) | unique partial index on `(repeat_rule_id, occurrence_date)`; a colliding insert is a no-op | **idempotent** |
| Re-import after the person deleted a row | `POST /transactions/bulk` | *nothing*: the dedupe queries filter `NOT deleted`, so the tombstone does not conflict | **NOT idempotent** — filed as `budget-z6ob` under `budget-4u4d` |

## Where each guarantee lives

### Bank sync

- Key: `import_id = '<provider>:<external txn id>'` (`sync.ts` header) and the
  `connection_transactions` shadow, whose uniqueness moved from the provider/external pair
  to per budget in `0106_connection_transactions_per_budget.sql`. An existing row is looked
  up before insert, and a shadowed-but-deleted row is skipped rather than resurrected.
- Concurrency: the connection row is locked and `last_synced_at` is compared inside the
  transaction (`sync.ts` `syncOnce`), so two syncs of one connection cannot both decide a
  row is new; the loser returns `null` and is retried.
- Test: `api/src/connections/sync-idempotent.test.ts` — "running the same sync twice is a
  no-op" (3 added, then `{ added: 0, duplicates: 3 }`), plus the deleted-row and tombstone
  cases ("skipped, stays deleted").

### Statement / CSV import

- Key, generated rows: `YNAB:<milliunits>:<date>:<payee key>:<occurrence>`, with the
  occurrence number only breaking ties inside one (amount, date, text); an occurrence
  `<=` an existing one is a re-import, a larger one is a second ride/coffee.
- Key, rows carrying the file's own id (YNAB export): that id, matched exactly.
- Second line of defence: every stored row is also recognised by its statement text at the
  same (amount, date) under **any** key (`textsAtBase` in `transactions.ts`), so a payee
  renamed, merged or re-resolved by a rule since the first import cannot bring the same
  file row in again. This is the fix that came out of the Casa/Empresa `-800,00` duplicate
  (`tk/budget-pzrk`).
- Uniqueness is enforced by the partial index `transactions_account_import_id_uq`
  (`0004_ynab_compat.sql`) and `ON CONFLICT … DO NOTHING`, so even two concurrent batches
  of one file cannot both insert: the loser counts the row as a duplicate.
- Test: `api/src/budget/routes/transactions.test.ts` — "imports a batch once, dedupes
  re-import, applies balance exactly once" (3 imported, then `{ imported: 0, duplicates: 3 }`,
  balance unchanged), plus the case-variant payee re-import and the chosen-payee-after-text
  direction that duplicated in production.

### Backup restore

- The handler wipes the selected sections (`store/restore.ts`, `REGISTER_WIPE_TABLES` /
  `PLAN_WIPE_TABLES`) and re-inserts in one transaction; ids are regenerated, so a second
  run of the same payload leaves the same content and no extra rows.
- Test: `api/src/budget/routes/budget-restore.test.ts` — "re-restore wipes and rebuilds
  idempotently".
- Note, not idempotency: a restore is a **replace**, so restoring an old backup on top of
  newer work deletes that work. That is the feature, not a bug.

### Production import

- `replaceBudget` (`api/scripts/import-prod/sink.ts`) deletes every row it owns (scoped by
  the budget, by the plan's user ids and connection ids) child-first and inserts parent-first
  with production's own ids, all in one transaction; `tableStats` fingerprints the served
  columns per table and the runbook's acceptance check is "on a second run this list is
  empty" (`docs/runbooks/import-prod.md`).
- New test: `api/scripts/import-prod/sink.test.ts` — runs the real plan from the shared
  fixture twice and asserts identical row counts and identical fingerprints, then changes
  one planned memo and asserts the fingerprint moves (so the check cannot pass vacuously).
  Verified by mutation: removing the delete pass makes the test fail with `users_pkey`.
- The fixture moved out of `map.test.ts` into `api/scripts/import-prod/fixture.ts` so both
  suites use the same production-shaped snapshot.

## The case that is not idempotent

**Scenario.** `POST /transactions/bulk` a statement; the register shows the rows. Delete one
of them (soft delete, as the app does). Import the same file again: the deleted row is
inserted again (a new row, same amount/date/payee).

**Why.** Both dedupe readers are scoped to live rows —
`findImportIdsLike`/`findImportRowTexts` (`api/src/budget/store/transactions.ts`) filter
`NOT deleted` — and the unique index `transactions_account_import_id_uq` is
`WHERE import_id IS NOT NULL AND NOT deleted`. So the tombstone is invisible to the import.

**Why it is not fixed here.** Making the import skip a tombstone changes what the app does
for the owner (a deliberately deleted row would stay deleted on a re-import), and the two
imports disagree today: bank sync already skips tombstones and never resurrects. Choosing
one behaviour is a product decision, so it is documented and filed as `budget-z6ob` under
`budget-4u4d`.

**What to avoid until then.** Don't delete imported rows and then re-import the same
statement expecting them to stay deleted — delete them after the last import of that file,
or delete the rows from a file you will not import again.

## Known edges that are not duplicates

- A statement row whose generated `import_id` collides with an existing row (same amount,
  date, payee key and unmatched text) is counted as a duplicate instead of taking the next
  occurrence number. Not reachable with a real statement — a second row of the same amount
  on the same day under the same payee gets an earlier occurrence first — and left as is
  (`docs/evidence/balance-gaps/REPORT.md`, closing notes).
- Two rows inside **one** file with the same (amount, date, text) are imported as
  occurrence 1 and 2, so a genuine double charge on one day is kept, as YNAB does.
- Deleting a payee does not break the dedupe: payees are soft-deleted and re-importing the
  same text resolves to the same payee row (`findPayeeRowByName` does not filter `deleted`,
  `upsertPayee` conflicts on (budget, name)), and `textsAtBase` covers the payee that
  changed.

## Checks

From `api/`:

```
bunx tsc --noEmit                                  → clean
bunx eslint .                                      → clean
BUDGET_TEST_PG_BASE=postgres://postgres:postgres@192.168.65.2:5432 \
  BUDGET_REQUIRE_TEST_DB=1 bun test                → 1835 pass, 2 skip, 0 fail (1837 tests, 108 files)
```

`map.test.ts` alone after the fixture extraction: 24 pass. `sink.test.ts`: 2 pass.
