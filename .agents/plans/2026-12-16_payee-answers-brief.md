---
title: "Payee answers: brief for the builders"
date: 2026-12-16
description: What the owner asked for (one standing answer per payee, None and Transfers grouped by payee, reconciliation transfers, Potential duplicates), the rules of work, and what done means. Epic budget-yvuw.
tags: [payees, categorize, transfers, reconciliation, duplicates, budget-yvuw]
---

# Payee answers: brief

Epic `budget-yvuw`. Tasks, in build order:

| Task | What |
|---|---|
| `budget-oe8f` | Server base: one standing answer per payee |
| `budget-8l4p` | Transfers tab grouped by payee; reconciliation transfers; remove the source design |
| `budget-2ddn` | None tab grouped by payee |
| `budget-slqx` | Potential duplicates tab |
| `budget-1qdm` | Payees page: see and change a payee's answer |

Read first: `AGENTS.md`, `docs/architecture.md`, `docs/decisions.md` (search: payees,
categorization, renaming rules, transfers, budget-dldp), `docs/i18n.md`.

## The owner's words (condensed, 2026-12-16)

- "Edit once for that payee, edit everywhere." Choosing a category for a payee fills
  every waiting transaction of that payee and future ones "will come classified again".
  "This edits the payee."
- "Changing the bundle won't change the ones we did by hand."
- "If you classify a transfer payee as a category it will always be like this; if I want
  to change it I would need to go on the Payees page."
- None: "group by payee and edit by payee or individually, like Bundles: we can change
  the category of the whole bundle or edit one by one". Counts: "payees / transaction
  count, show both values". One by one stays as it is.
- Transfers: "group by payee, those are bulk change only". "If they don't have matches
  they cannot be transfers, they are just transactions to a payee. If the payee is a
  transfer payee we either find the transaction or offer to create the transaction."
  A created other side must be flagged "as a special transfer, like a reconciliation
  transfer, so we can dedup it in the future". "Add a new tab for potential duplicates."
- Standard: "FIX EXISTING CODE, refactor, don't pile on top, fix bases, remake, don't
  just make it work. This is an architectural change, no hacks."

## What exists (verify, do not trust)

- `payees.categorization_mode` (`auto | fixed | never`) and `payees.default_category_id`
  (migration 0007): `fixed` + a default category is already "this payee always gets this
  category". Find every reader and writer (`api/src/budget/domain/categorization.ts`,
  `routes/payees.ts`, `routes/payee-suggestions.ts`, `store/payees.ts`, the import and
  sync paths, the categorize engine in `api/src/categorize/`) and state what it does
  today to rows already stored and to new imports.
- A per-payee transfer rule (`budget_payees_set_transfer_rule`, modes
  `auto | account | never`, `wait_days`, `no_match`) and renaming rules on a transfer
  payee ("Transfer : <account>") that give imported rows a transfer hint.
- Commits `12d193f` and `01d10a7` (task budget-dldp, this morning, older direction):
  `budget_transfers_assign` with a recorded one-step undo (`transfer_assignments`,
  `transfer_assignment_rows`, migration 0137, ALREADY APPLIED to the dev database, so
  0137 must not be edited or renumbered: change the schema with a new additive migration),
  `domain/transfer-assign.ts`, `domain/rename-rules.ts`, the shared per-row link step in
  `transfer-links.ts`, `AssignedList.tsx`. KEEP these as the base.
  REMOVE from those commits: the source model (`shared/src/domain/transferSources.ts`,
  client `transferSources.logic.ts`, `SourceCard.tsx`, `useSourceCard.ts`, `source.*`
  strings), matcher-made mirrors for new imports (`PlannedMirror` / `fresh` in
  `planTransfers`, `mirrorable()`, `transferByRule`, `freshHinted`, the mirror loop in
  `linkTransfers`), silent mirror adoption (`adoptBankRowsForMirrors`, `oneToOne`,
  `listAdoptableMirrors`), and the test expectations changed to assert them.
- Known defects found by a read-only design pass today (confirm each, fix the ones in
  your path):
  1. `upsertPayee` (`api/src/budget/domain/transactions.ts` ~64) does
     `ON CONFLICT (budget_id, name)` without checking `deleted`.
  2. `connections/sync.ts` ~707 compares a row's payee name with
     `last_synced_payload.payee`; a payee change freezes the row at the next sync unless
     the name is kept in step (only `rename-apply`'s `setRowPayees` does).
  3. Two merge implementations (`routes/payees.ts` ~210 and `absorbPayee` in
     `domain/transfer-payees.ts` ~197).

## What to build

### 1. The payee answer (`budget-oe8f`)

One concept, one place: a payee has at most one standing answer, either "category C" or
"transfer with account A". Reshape the existing columns and rules into it; do not add a
third mechanism beside `categorization_mode`/`default_category_id` and the transfer
rule. Say in the design what each old piece becomes and what is deleted.

- Setting an answer is ONE server operation in one transaction: store the answer, apply
  it to every waiting row of that payee (uncategorized, not split, not already a
  transfer, not set by hand), record the step so it can be undone as one, return counts.
- "Set by hand" must be a fact the database knows, not a guess. Find how the code tells
  an untouched imported row from an edited one today (the matcher's `untouched`, the
  sync shadow) and define it once. A row a person categorized individually is never
  changed by a payee answer, then or later.
- Future rows: an import or bank sync row that lands on a payee with an answer gets it
  at import. For a transfer answer see section 2: nothing is created silently.
- Changing or clearing an answer: on the Payees page (`budget-1qdm`). Decide and state
  what changing does to rows the old answer filled (my default: rows filled by the
  answer and not touched since follow the new answer; say if the code makes that
  unsafe).
- Undo: one step, from the toast and findable later (extend the "Assigned" record and
  list from budget-dldp so it covers category answers too, rather than a second ledger).
- Which payee does a row belong to? Rows grouped under a payee must be exactly the rows
  the answer will fill. If bank text variants ("YURI FREIRE LIMA" / "Yuri Freire Lima")
  are different payees today, that is a payee merge problem (later work), not something
  to paper over here; report how many such near-duplicates Casa has.

### 2. Transfers by payee (`budget-8l4p`)

- The Transfers tab lists payees whose waiting rows the bank marks as transfers, one
  card per payee (keep the account sub-tabs and `?with=` only if they still earn their
  place; say what you decided). Bulk only: no per-row answering there.
- Per card: "Transfer with: <account>" or "Not a transfer" (then it is an ordinary
  payee and shows up in None / Bundles for a category).
- Choosing an account: rows with a matching row in that account (equal and opposite
  amount, within the matcher's window, account rules respected) are linked. For rows
  with NO match the card says how many, and OFFERS "create the other side for these N"
  as an explicit, separate choice, default off. Without it those rows stay waiting.
- A created other side is a reconciliation transfer: a stored flag on the row (additive
  migration), visible in the register (a small tag), kept by export/restore and the
  prod import allowlist if those enumerate columns (check `api/scripts/import-prod`,
  `budget-export`, `budget-restore`; a column they do not classify fails their tests).
- Remove the automatic mirrors and silent adoption listed above. The matcher goes back
  to: hinted rows wait as suggestions; nothing is created without a person.
- Pair suggestions with a real match (`sure`, `choose`, `refused`) and the AI's transfer
  answers: keep them only where they still fit; do not leave two parallel UIs.

### 3. None by payee (`budget-2ddn`)

- None lists payees with waiting rows that have no suggestion, one card per payee,
  reusing the Bundles card (`BundleCard.tsx`, `BundlesView.tsx`, `useBundleExpansion`)
  rather than a look-alike. Header action: pick a category for the payee (this SETS THE
  PAYEE'S ANSWER, section 1). Expanded: each row can be categorized by itself (that is a
  hand-set row and does not set the payee's answer).
- Counts everywhere this tab is counted: "12 payees / 340 transactions".
- Existing multi-select on None rows: keep only if it still makes sense inside an
  expanded card; otherwise remove it. No dead code.
- Bundles tab: accepting a bundle's category for a payee should go through the same
  payee-answer operation if a bundle is per payee; say what a bundle is keyed by today
  and whether it should set the answer. Do not change Bundles' behaviour silently:
  report and ask if unclear.
- One by one: unchanged.

### 4. Potential duplicates (`budget-slqx`)

- A new Categorize tab `/categorize/duplicates`: each reconciliation transfer that has a
  real imported row in the same account with the same amount within N days (state N and
  why), side by side, with "Keep the bank row" (the bank row takes the created row's
  place in the transfer; the created row is deleted) and "Not the same" (remembered, not
  offered again). Both undoable. Count on the tab.
- Reuse the pairing rule the removed adoption code used, as a suggestion instead of a
  silent action.

### 5. Payees page (`budget-1qdm`)

- A payee's detail shows its standing answer and lets the person change or clear it,
  and lists the past assignments with Undo. Fold the existing "default category /
  categorization mode" and "treat as transfer" controls into this one control.

## Rules of work

- Work on `main` in the main checkout `/Users/yuri/Workdir/Yuri/budget`. No `tk work`,
  no branch, no worktree. Commit on main, small commits ending in the task id, e.g.
  `(budget-oe8f)`. NEVER `git push` (a push deploys production). Stage only your files;
  leave the uncommitted `.tasks/` changes alone. Do not rebase or pull.
- A dev stack runs from this checkout and the owner is looking at it: web :8091 (Metro),
  API :3100 (`bun --watch`, applies new migrations on reload), Postgres :55432
  (`budgetnew_dev`). Do not stop, restart or duplicate it. Because the API applies a
  migration the moment the file and its signature exist, get a migration right in a
  throwaway test database FIRST, then add it. Never edit an applied migration.
- The Postgres on :5432 belongs to another project: never use it. API tests:
  `BUDGET_TEST_PG_BASE=postgres://postgres:postgres@localhost:55432 BUDGET_TEST_DB=budgetnew_test_<name> BUDGET_REQUIRE_TEST_DB=1 bun test`
  and drop the database afterwards. Only `budgetnew_*` databases are ours.
- No `kubectl`, nothing touching production, no `budget-prod` tools, no writes to any
  remote system. Never `pkill`/`killall`; stop only what you started, by PID. Do not bind
  ports 3000, 8081, 5174, 5432, 7233, 8233, 3100, 8091, 5191, 55432, 57233, 58233.
- The local "Casa" budget (`b35979ff-cce2-4226-9d70-bfc8b45bf1ec`) is the owner's copy
  of real data. Test in the browser on small payees, undo what you did, and report
  exactly what you left changed. Do not answer the owner's big payees for them.
- AGENTS.md rules apply: contracts with zod input and output, thin handlers, SQL in
  `budget/store`, rules in `budget/domain`, samples in `access.test.ts` /
  `catalog-outputs.test.ts`, additive migrations 0100+ with `MIGRATION_SIGNATURES`,
  client data through RTK Query, every string in the i18n catalogs (English and pt-BR),
  files under ~600 lines (`useCategorizeAccept.ts` is already over: leave it shorter).
- Delete what the new design replaces. No second path beside an old one.
- If something in this brief turns out wrong or impossible, stop and report it rather
  than building around it.

## Done means, per task

- Design note for the task appended to `.agents/plans/2026-12-16_payee-answers.md`
  (decisions and why, what was deleted) before the code.
- `bunx tsc --noEmit`, `bunx eslint .`, `bun test` clean in every package touched; API
  DB tests run against a real test database (paste the command and the tail).
- Browser proof with `agent-browser` on http://localhost:8091 (budget picker first:
  open "Casa", not "Casa (seed demo)"), screenshots attached with
  `tk attach <task> --evidence <file>`.
- A report in plain words: what the person can do now, what was decided and why, what
  was deleted, files changed, check tails, screenshots, what was left changed in the
  local database, what is undone or uncertain.
