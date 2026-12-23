---
title: "Payee answers, steps 2 to 5 and step-1 fixes: worker brief"
date: 2026-12-20
description: Current brief for the workers finishing epic budget-yvuw. Supersedes the outdated parts of 2026-12-16_payee-answers-brief.md (ids, migrations, dev data, step 1 status).
tags: [payees, categorize, transfers, reconciliation, duplicates, budget-yvuw]
---

# Read first

`AGENTS.md`; this file; `.agents/plans/2026-12-16_payee-answers-brief.md` ONLY for
"The owner's words" and sections 2 to 5 of "What to build";
`.agents/plans/2026-12-16_payee-answer-design.md`; `docs/architecture.md`;
`git log --oneline -25`.

# State (verified 2026-12-20)

- Step 1 is on main (811b2ff, f1ede85): `PUT /payees/:id/answer`
  (`budget_payees_set_answer`): a payee's one standing answer is a category, or
  "transfer" with an OPTIONAL default account. A transfer answer links each waiting row
  to its real match in any account; unmatched rows stay waiting; nothing is created
  automatically; one undoable step in `transfer_assignments`.
- Ids are 11-char short ids (text). Migrations: `0001_baseline.sql` is everything; ours
  is `0002_*`; another session owns `0003_*`. Rule in AGENTS.md "Adding an endpoint" 4.
- Dev database `budgetnew_dev` (:55432) holds only the seed ("Casa" `aaaa0000001`,
  "Trabalho"). Build data in tests; for browser proof create rows through the API/app.
- Dev stack runs from this checkout (web :8091, API :3100 with `bun --watch`, which
  applies a new migration file as soon as it lands). Never stop or restart it. Prove a
  migration in a throwaway test database first.
- ANOTHER SESSION is editing this checkout. Its files, DO NOT TOUCH:
  `api/src/connections/sync.ts`, `api/src/budget/domain/transactions.ts`,
  `api/src/budget/store/transactions.ts`, `api/src/budget/store/rename-rules.ts`,
  `shared/src/contracts/budget/payees.ts` (rename-rule parts), `schemas.ts`
  ruleMatchTypeSchema, `shared/src/contracts/budget/transactions.ts`,
  `client/src/features/import/*`, `client/src/budget/data/mapping.ts`,
  `client/src/features/payees/{RenamingCard.tsx,renameRules.logic.ts,useRenameRules.ts}`,
  and every file `git status` shows modified that you did not modify (today:
  `AccountsScreen.tsx`, `features/settings/*`, `shell/BudgetLayout.tsx`,
  `shell/context.ts`). Never stage, revert or "fix" them. If the tree does not
  typecheck because of THEIR half-done edits, say so and test your own packages.
- Ours: `api/src/budget/store/transfers.ts`, `domain/transfer-*.ts`,
  `domain/payee-answer.ts`, `routes/transfers.ts`, `api/src/categorize/*`, shared
  transfer contracts and outputs, `client/src/features/categorize/*`,
  `client/src/features/transfers/*`, other `client/src/features/payees/*`.

# Rules

Work on `main` in this checkout. No branch, worktree, `tk work/finish/close`. NEVER
`git push`, pull, rebase, stash, reset, or checkout/restore of files. `git add` only
files you changed, by path (never `-A`, never `.tasks/`). Small commits ending in the
task id. Never use Postgres :5432. No kubectl, nothing touching production, no
budget-prod tools, never pkill/killall. API tests:
`BUDGET_TEST_PG_BASE=postgres://postgres:postgres@localhost:55432 BUDGET_TEST_DB=budgetnew_test_<name> BUDGET_REQUIRE_TEST_DB=1 bun test`
(drop the database after). Strings in i18n catalogs, en + pt-BR. Delete what the new
design replaces; no second path beside an old one. Progress: `tk note <task> "..."`.
If something here is wrong or impossible, stop and report.

Done, per task: `bunx tsc --noEmit`, `bunx eslint .`, `bun test` clean in each package
you touched (API against a real test database); screenshots with `agent-browser` on
http://localhost:8091 attached via `tk attach <task> --evidence <file>`; a plain-words
report: what the person can do, decisions and why, what was deleted, files, check tails,
what you left in the dev database.

# Task A: budget-8l4p, Transfers grouped by payee + reconciliation transfers

Owner: "group by payee, those are bulk change only"; "if they don't have matches they
cannot be transfers, they are just transactions to a payee; if the payee is a transfer
payee we either find the transaction or offer to create the transaction"; a created
other side is flagged "like a reconciliation transfer so we can dedup it in the future".

1. Server. Migration `0002_*`: a stored reconciliation flag on a transaction created as
   the other side of a transfer at a person's explicit request. Set it where the
   link-or-create step creates a row (`transfer-links.ts`); expose it on transaction
   outputs; keep it through export/restore and `api/scripts/import-prod` if they
   enumerate columns. One explicit operation: "create the other side for these N
   unmatched rows of this payee in account A": one transaction, one undoable step in the
   same assignment ledger.
2. Fold in (store/transfers.ts, `CANDIDATE_SELECT` ~84): replace `m.state AS mark,` with
   `CASE WHEN m.state = 'manual' AND m.released IS NOT NULL AND NOT EXISTS (SELECT 1 FROM transactions lg WHERE lg.id = (m.released->>'by') AND NOT lg.deleted) THEN NULL ELSE m.state END AS mark,`
   (no uuid cast). Test: a 'manual' mark whose `released.by` row is deleted; run
   linkTransfers; it links. Leave the other `m.state AS mark` (~528) unless it feeds
   matching.
3. Client Transfers tab: one card per PAYEE whose waiting rows look like transfers.
   Delete the source model (`SourceCard.tsx`, `useSourceCard.ts`,
   `transferSources.logic.ts`, `shared/src/domain/transferSources.ts` if unused, their
   strings). Card: payee, rows, total, date range, how many have a real match. Actions:
   "Transfer" (sets the payee's transfer answer; toast: N linked, M without a match),
   optional default account; an explicit, separate, default-off "Create the other side
   for these M in <account>"; "Not a transfer" (the payee is then an ordinary payee
   needing a category: store it with what exists and say how). No per-row answering.
   Keep the account sub-tabs only if they still earn their place. Real pair suggestions
   and the AI's transfer answers: keep only where they fit; no two parallel UIs.
4. Register: a small "reconciliation" tag on flagged rows. `AccountsScreen.tsx` belongs
   to the other session right now: put the tag in the row component, not that file.

# Task B: budget-oe8f, review fixes for step 1 (each with a DB test)

2. Ambiguous rows are linked by closest date (transfer-matcher.ts ~465-475; readView
   ~622-627 shows it `sure`; payee-answer.ts ~189 links it; linkTransfers
   transfer-links.ts ~149 auto-links with method `rule` at every import;
   transfer-matcher.test.ts ~308 asserts it). Rule: several possible other sides = stays
   waiting, counted `ambiguous`, never guessed.
3. A category answer fills rows the person chose to "Leave uncategorized" and rows the
   queue sends to Transfers: `payeeRowsWaitingForCategory` (categorize/waiting.ts
   ~22-29) lacks the queue's `and not decided` (queue-store.ts ~194-195) and the
   TOP_SUGGESTION_KIND split. Use the queue's own definition (one shared fragment).
4. `fillWithCategory` (payee-answer.ts ~148-152) neither locks nor re-checks the row
   (transaction-update.ts ~44); the accept path does (decision-store.ts ~274-275). Lock,
   re-check; a row categorized meanwhile is skipped (set by hand).
5. Payees with over 1000 waiting rows never finish (payee-answer.ts ~106-108, ~149).
   Fill all in one step.
6. `transfers_link` `remember_payee` (transfer-links.ts ~386-393) writes an answer with
   no step and no import lock; contract text stale. Remove `remember_payee`.
7. A row moved to another payee that kept category C is cleared when the OLD payee's
   answer changes (store/transfers.ts ~607-610). Also require the row still on that payee.
8. `countSkipped` raw SQL in the domain (payee-answer.ts ~257-273): move to store. The
   dynamic import of categorize (payee-answer.ts ~239): fix the dependency direction.
9. Missing DB tests: category fill, set-by-hand guard, re-open on change, undo of a
   category step via budget_transfers_assignment_undo, ambiguous/unmatched/skipped counts.
NOT finding 1 (category answer at bank sync / statement import): the other session owns
those files; it comes later as Task F.

# Task C: budget-2ddn, None grouped by payee

Section 3 of the old brief. One card per payee (reuse `BundleCard`/`BundlesView`/
`useBundleExpansion`); header action sets the PAYEE'S ANSWER; expanded rows can be
categorized one by one (hand-set, does not set the answer). Counts as
"12 payees / 340 transactions" wherever the tab is counted. One by one: unchanged.

# Task D: budget-slqx, Potential duplicates tab

Section 4 of the old brief: `/categorize/duplicates`, each reconciliation transfer next
to a real imported row in the same account with the same amount within the matcher's
window; "Keep the bank row" / "Not the same", both undoable; count on the tab.

# Task E: budget-1qdm, Payees page answer control

Section 5 of the old brief: the payee detail shows, changes and clears the answer, and
lists its past steps with Undo. Not the three rename-rule files (other session).

# Task G: budget-zxip, Transfers tab by counterparty metadata (owner, 2026-12-20)

Owner, verbatim: "in transfers, add metadata from pluggy, add a icon where u can see the
metadata, use metadata to group things in transfer, and change payee so u can associate
a transfer account with pluggy metadata ... i want this now, and deployed". Also: same
payee + same value on the other side means it is the same transaction: pair it, never
duplicate. Screenshot (group "Transfer from Contabilizei Bank Conta Corrente", five
"Pix enviado - Yuri freire lima … Agência: 0001 / Conta: 57930417" rows):
`/Users/yuri/.claude/projects/-Users-yuri-Workdir-Yuri-budget/04af98d0-a584-41aa-8fcb-8bb90a15ba75/tool-results/image-7ad082ac5120c5174fa28bc16ef1ec02b3b2fb54d5bc3cccc3a4f9cce58ce2f0.png`

Build on top of Task A's Transfers tab:
- (a) each row on the Transfers tab carries its stored metadata, with an icon on the row
  that opens it (readable key/value view, raw JSON available).
- (b) group rows by COUNTERPARTY when the row has one (document + agency/account), and
  fall back to the payee when it has none. E.g. all rows to Agência 0001 / Conta
  57930417 are one group; 9395 / 00109466 another.
- (c) one action on a group, and on the Payees page: "rows with this metadata are
  transfers with <account>". It saves a metadata rule plus the payee's transfer answer,
  and applies to the waiting rows through the existing answer / link path (real match
  linked; no match = waiting; other side only on explicit request, Task A).

Facts (main at a0b23c7, from the session that built metadata rules):
- Synced rows: `connection_transactions.raw_payload` (jsonb by transaction_id), not
  copied to transactions. Pluggy PIX shape:
  `{"description":"…","paymentData":{"payer":{"name","branchNumber","accountNumber","routingNumber","documentNumber":{"type","value"}},"receiver":{…same…},"paymentMethod":"PIX"}}`.
  Itaú often sends branch/account null: `documentNumber.value` is the only field always
  there. Counterparty = payer for an inflow, receiver for an outflow.
- Statement rows: `transactions.metadata` (jsonb, migration 0003):
  `{source, line, columns:{header:cell}, description, …}`; Contabilizei adds `type` and
  `counterparty:{name, document, agency, account}` (client
  `features/import/parsers/sources/contabilizei.ts` ~138, `counterpartyOf`).
- One SQL expression for either:
  `CASE WHEN cs.transaction_id IS NOT NULL THEN cs.raw_payload ELSE t.metadata END AS metadata`
  (`api/src/budget/store/rename-apply.ts`, listApplyRows). Reuse it, do not copy.
- Rows imported before a0b23c7 have metadata NULL (the owner's screenshot rows too):
  the key needs a text fallback from the stored import text,
  `/Ag[êe]ncia:\s*(\d+)\s*\/\s*Conta:\s*([\d-]+)/`.
- No counterparty helper exists. Create `shared/src/domain/counterparty.ts`:
  `counterpartyOf(metadata, {amountSign, text}) → {document, agency, account, name} | null`
  plus a stable key string, covering the Pluggy shape, the statement shape and the text
  fallback; tests. The client-only Contabilizei `counterpartyOf` should use it or be
  left alone if it belongs to the other session (features/import is theirs: do not edit).
- Rules: match_type `metadata`, condition in the jq subset of
  `shared/src/domain/metadata-match.ts` (max 500 chars); saved with
  `budget_payees_rename_rules_add`; past rows via `_apply_preview` / `_apply`; picking in
  `shared/src/domain/payee-rule-match.ts` (metadata rules beat text rules). Examples:
  `.counterparty.agency == "0001" and .counterparty.account == "57930417"`;
  `.paymentData.payer.documentNumber.value == "54.066.665/0001-27"`;
  `.paymentData.payer.branchNumber == "0001" and .paymentData.payer.accountNumber == "03113242-4"`.
  A metadata rule cannot match a row whose metadata is NULL: for old rows the action
  must also save a text rule (`contains "Conta: 57930417"`).
- The rule builder must generate the condition from the counterparty key in ONE place
  (shared), so the group shown and the rule saved cannot disagree.

# Task H: budget-haib, Payees page multi-select merge

Owner: "a page payee that list all payee i can multiselect and merge them". Casa had
60+ groups of near-duplicate payees (`Dl *Uberrides` / `DL *UberRides`), and a payee
answer fills one spelling only, so merging is what makes "edit once" work.

Your files: `api/src/budget/routes/payees.ts` (merge handler), `api/src/budget/store/payees.ts`,
new `api/src/budget/domain/payee-merge.ts` (+ a store file if needed),
`shared/src/contracts/budget/payees.ts` (ADD a new operation only; another session edited
the rename-rule parts recently: re-read before editing, add by path), a new migration
`0004_*` if you need a ledger table (0002 and 0003 are taken; prove it in a throwaway
test DB first; short ids per AGENTS.md), `client/src/features/payees/*`,
`client/src/budget/data/api/payees.ts` (or wherever payee endpoints live). NOT yours:
everything listed as belonging to other workers in "State", plus
`api/src/budget/domain/payee-answer.ts`, `domain/categorization.ts`,
`api/src/categorize/*`, transfer files, `client/src/features/categorize/*`,
`features/transfers/*`.

Findings from a read-only design (Dec 16; the code moved since: verify each):
1. There were two merge implementations: the route merge (moves live transactions and
   rename rules, deletes the source) and `absorbPayee` (domain/transfer-payees.ts, moved
   every reference through a `PAYEE_REFERENCES` list). Some was deleted by ef9ec50. End
   state: ONE merge implementation and ONE list of payee references.
2. Merged names come back: `upsertPayee` (domain/transactions.ts) does
   `ON CONFLICT (budget_id, name)` without checking `deleted`, so a new bank row with the
   merged payee's exact text lands on the deleted payee, invisible on the Payees page.
   After a merge every disappearing name becomes a rename rule (`is <old name>`) on the
   kept payee so future rows land there, and the person can see/edit those rules.
   domain/transactions.ts belongs to another worker today: do not edit it; if the fix
   needs it, describe the change in your report and I will route it.
3. Bank sync compares a row's payee name with `last_synced_payload.payee`
   (connections/sync.ts): re-pointing rows to another payee must keep that in step or the
   next sync freezes/reverts them. `rename-apply`'s `setRowPayees` already does this:
   reuse it, do not copy.
4. List every table with a `payee_id` (from 0001_baseline.sql + 0002/0003) and say what
   the merge does with each: transactions (deleted ones too), subtransactions, scheduled
   rows / repeat rules, rename rules (conflicts), the payee's standing answer
   (`default_category_id` / transfer answer: the kept payee's answer wins; if only a
   merged one has an answer, the kept payee takes it; two different answers: keep the
   target's and report it), categorize suggestions / decisions keyed by payee,
   `transfer_assignments.payee_id`, payee locations, hidden flag.
5. One operation: N source payees into one target, optional new name for the target,
   ONE transaction, under the import lock (see how payee-answer.ts takes it), refusing
   transfer payees and other budgets' ids, idempotent on retry.
6. Undo: recorded server-side (which rows moved from which payee, the rules created,
   the names, the answers) and one operation to undo a merge, like the assignment ledger;
   undo restores only what is still as the merge left it.
7. Contract with input AND output, thin handler, SQL in budget/store, samples in
   `access.test.ts` / `catalog-outputs.test.ts`, DB tests for 2 to 6.

Client: the Payees list gets multi-select (reuse `client/src/ui/useRowSelection.ts`,
`ui/SelectableRow.tsx`, `ui/SelectionPill.tsx`, `domain/rowSelection.ts`: checkbox,
cmd/ctrl-click, shift range, select all, Esc) and a "Merge" action opening one dialog:
the selected payees with their row counts, which one is kept (pick), an editable name,
"previous names → kept name", and what happens to answers; after merging a toast with
Undo and a place on the page to undo later. The existing single "Merge into…" and
delete-with-transactions flows go through the same dialog and the same operation
(delete `MergePrompt.tsx` if replaced). Phone layout works. Strings en + pt-BR.

# Task B finding 2, REVISED rule (2026-12-21, replaces "several candidates = wait")

The owner told another session: "if same payee and value means is same transaction"
(pair it, never duplicate); same value a few days apart → pair each with the closest
date, one-to-one; same day to two banks → the Agência/Conta in the text (the
counterparty) decides. In their data 25 of 29 unlinked rows had several same-amount
candidates and all but 3 resolved once the counterparty account picked the bank.

So, for a row whose payee has a transfer answer:
1. Narrow the candidates by counterparty first: when `counterpartyOf` (shared/src/domain/
   counterparty.ts) names an account that is one of the budget's accounts, only
   candidates in that account remain.
2. If the remaining candidates are all in ONE account (same amount, within the window),
   pair one-to-one by closest date: they are interchangeable, the balances come out the
   same.
3. Only when candidates remain in DIFFERENT accounts and nothing decides between them is
   the row ambiguous: it waits as `choose`, is counted `ambiguous`, never linked by guess.
4. An edited / hand-touched row is still never auto-linked at import.
Tests for each of the four.

# Task D-server: budget-slqx, Potential duplicates (server only)

A reconciliation transfer is a row created as the other side of a transfer at a
person's request (`transactions.reconciliation_transfer`, migration 0002). When the
real bank row for that money arrives later, both exist: a potential duplicate.

Build (NEW files only, plus additive contract entries; do not edit transfer-matcher.ts,
transfer-links.ts, transfer-assign.ts, store/transfers.ts, routes/transfers.ts,
categorize files, features/* client files):
- A read `budget_duplicates_list` (new contract file shared/src/contracts/budget/duplicates.ts,
  row schema in outputs.ts appended at the end, exported from the barrel): each live
  reconciliation-transfer row that has a real imported row (has an import id / bank
  link, not itself a reconciliation row, not already linked as a transfer) in the SAME
  account with the SAME signed amount within the matcher's window
  (`MAX_TRANSFER_DAYS_APART`), with both rows' date, amount, payee, bank text and the
  transfer's other account. Several candidates: list them, closest date first. Pairs
  the person refused are excluded.
- `budget_duplicates_keep_bank_row`: the bank row takes the reconciliation row's place
  in the transfer (linked to the same other leg), the reconciliation row is deleted,
  recorded so it can be undone as ONE step; and `budget_duplicates_dismiss` ("not the
  same", remembered, not offered again), also undoable; one undo operation. Reuse the
  existing assignment ledger if it fits honestly; otherwise a small new table
  (migration `0004_*` or the next free number: check api/db/migrations; another worker
  may also add one, so pick the next free number at commit time and prove it in a
  throwaway test DB first).
- Handler thin, SQL in api/src/budget/store/duplicates.ts, rules in
  api/src/budget/domain/duplicates.ts, mounted like the other budget routes, samples in
  access.test.ts / catalog-outputs.test.ts, DB tests: a pair is listed; keep swaps the
  link and deletes the created row; undo restores both; dismiss hides it; undo of
  dismiss brings it back; a row in another account or outside the window is not listed.
- Client data layer only: endpoints in client/src/budget/data/api/ (a new duplicates.ts
  area file, re-exported from data/api.ts). No screens.
