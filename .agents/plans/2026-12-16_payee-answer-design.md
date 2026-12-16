---
title: "The payee answer: design (budget-oe8f)"
date: 2026-12-16
description: One standing answer per payee - what it is, where it is stored, what each existing piece becomes or stops being, which rows it fills, how "set by hand" is decided from facts the database already has, how it is applied, recorded and taken back, what the three released-client operations become, and what is removed from the mirror machinery. Revision 3 folds in the owner's three changes (transfer answers never narrow matching, legacy modes map instead of refusing, the apply fills exactly what Categorize and the transfer suggestions show). Epic budget-yvuw, section 1 of the brief.
tags: [payees, categorize, transfers, answers, budget-oe8f, budget-yvuw]
---

# The payee answer

Brief: `.agents/plans/2026-12-16_payee-answers-brief.md`, section 1. This is the
design to review before any code is written. Everything below was checked against
the repository and the dev database (`budgetnew_dev` on :55432) on 2026-12-16;
numbers are quoted where they decide something. Revision 2 folded in the owner's
four corrections (A released clients, B additive-only migrations, C backups and
the production copy, D transfer-payee renaming rules). **Revision 3 (§17) is the
owner's go, with three changes; where §17 differs from §1-§16, §17 wins.**

## 1. What an answer is

> A payee has **at most one** standing answer. Either "category C" or "transfer
> with account A". Never both, never a third kind.

It is the person's standing instruction for the rows of that payee: the rows
waiting now, and the rows that arrive later. It is not a guess, not a confidence,
not a suggestion. The person set it; the server obeys it until they change it.

On the wire, one shape, defined once in `shared/src/contracts/budget/outputs.ts`
and reused by the read and the write:

```ts
export const payeeAnswerSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('category'), category_id: id }),
  z.object({ kind: z.literal('transfer'), account_id: id }),
]);
```

`payeeAdminRowSchema.answer` is `payeeAnswerSchema.nullable()` - null means the
payee has no answer.

## 2. Where it is stored: nothing new

No new column, no new table, no third mechanism. The two columns that exist
already *are* the two kinds:

|the answer|is stored as|
|---|---|
|category C|`payees.default_category_id = C`|
|transfer with A|`payees.transfer_rule = 'account'` and `payees.transfer_rule_account_id = A`|
|no answer|both null|

The kind is derived, never stored twice. One SQL fragment in
`api/src/budget/store/payees.ts` is the only place that spells it out:

```sql
-- PAYEE_ANSWER_SQL (alias `p`)
case when p.transfer_rule_account_id is not null then 'transfer'
     when p.default_category_id is not null      then 'category' end
```

**Transfer wins when both columns are somehow set.** That can only happen
through old code (see §3 below), and a transfer row carries no category at all,
so the safer read is the one that keeps the money out of a category. The next
write through the answer operation cleans the pair up.

**The invariant is enforced by the one write path, not by a CHECK constraint**
(correction B). The constraint `payees_one_answer` *can* be violated by the
currently deployed code during a rollout: the old `budget_payees_set_categorization`
writes `default_category_id` without touching `transfer_rule_account_id`
(`api/src/budget/store/payees.ts:212`), and the old `budget_payees_set_transfer_rule`
writes `transfer_rule_account_id` without clearing `default_category_id`. Old api
pods and released iOS builds do exactly that, so a CHECK added in 0138 would make
them fail mid-rollout. 0138 therefore adds **no constraint**; the answer operation
always nulls the other kind's column in the same statement, and the constraint is
left for a later migration once nothing old writes those columns.

Checked before relying on it: across every budget in the dev database, **0 payees
have both**, and of 1828 live payees, 1828 are `categorization_mode='auto'` with
**no** `default_category_id` at all. The category half therefore adopts an empty
column - nothing to migrate, nothing to lose.

## 3. What each existing piece becomes

|piece|becomes|
|---|---|
|`payees.default_category_id`|**the category answer.** Kept, now the single source. Today only read when the mode is `fixed`; from now on, set means "this payee's answer".|
|`payees.categorization_mode`|**deleted as a concept.** The column stays in the table (additive-only), nothing reads or writes it again, and the wire field is **derived** (§13), not read from the column.|
|&nbsp;&nbsp;mode `auto`|**deleted.** It guessed a category from the majority of the payee's last rows and filled new rows with it, without the person ever saying so. That is exactly the "quietly decides things" the owner is removing. `suggestCategory()` and the `CategorizationMode` type go with it. What it does today, measured: §14.|
|&nbsp;&nbsp;mode `fixed`|**is** the category answer (`default_category_id`).|
|&nbsp;&nbsp;mode `never`|**deleted**; it means "no answer", which is now simply a null answer.|
|`payees.transfer_rule = 'account'` + `transfer_rule_account_id`|**the transfer answer.** Kept as is.|
|&nbsp;&nbsp;rule `auto`|**deleted.** "A transfer with whichever account happens to match" names no account, so it is not an answer. One payee in the whole dev database uses it ("Pix enviado Yuri freire lima", Casa); 0138 clears it.|
|&nbsp;&nbsp;rule `never`|**deleted.** "Never a transfer" is a refusal, not an answer: the row-level refusal (`transfer_marks.dismissed`) already carries that meaning. 0 payees use it.|
|`transfer_rule_no_match`, `transfer_rule_wait_days`, `transfer_rule_since`|**deleted as concepts** (columns kept, unread). They configured "wait N days, then invent the other side of the transfer" - the mirror machinery removed in §8. 0 payees in the dev database ever set `transfer_rule_since`.|
|`payees.inferred_category_id` / `_name` on the admin row|**kept**, renamed in meaning: a read-only *hint* for the Payees page ("most of this payee's rows are C - make that the answer?"). `inferDefaultCategory()` stays, as a suggestion the person accepts, never as something silently applied.|
|`budget_payees_set_categorization`|**kept for released clients** as a thin adapter onto the answer operation (§13).|
|`budget_payees_set_transfer_rule`|**kept for released clients** as a thin adapter (§13); `apply_to_past`, `no_match` and `wait_days` are accepted and ignored.|
|`budget_payees_transfer_rule_get`|**kept for released clients**, answered from the payee's answer (§13).|
|a renaming rule remembered on `Transfer : A` when assigning transfers (budget-dldp)|**deleted for new steps.** It was a second way to say "rows with this bank text are transfers with A" - that is the payee's answer now. Existing rules are converted and dropped: §12.|
|`transfer_assignments` + `transfer_assignment_rows` (0137)|**extended** to be the one "an answer was applied" ledger, for both kinds - not a second ledger. **The table name stays**: 0137 is already applied, and migration self-healing re-runs a file whose probe is absent, so renaming the table would make a re-run recreate an empty one.|
|`suggestedCategoryForPayee()`|**becomes** `answerCategoryForPayee()`: one read of `default_category_id`, no history query, no majority vote.|

Three operations become one:

```
budget_payees_set_answer   PUT /payees/:id/answer   (write, exposed everywhere)
  input:  { id, budget_id, answer: payeeAnswerSchema | null }
  output: { answer, filled, reopened, skipped, remaining, assignment_id }
```

## 4. Which rows an answer fills

A "waiting row" is not a new idea, and this design does not invent a second
definition of it. It reuses the one the Categorize queue already uses
(`CANDIDATE_OUTFLOW` + `CANDIDATE_BASE`, `api/src/categorize/store.ts`): a live,
not-upcoming outflow of an open on-budget account, with no category, not split,
not already a transfer (no pointer, no transfer payee, no hint), not refused, not
a starting-balance row. Exported from there and imported by the payee store, so
the rows an answer fills are exactly the rows the None tab shows.

Two consequences worth saying out loud:

- **Inflows are not filled.** The queue is outflow-only by design (an inflow is
  either a transfer or money arriving; neither takes a category). An inflow of a
  payee with a category answer stays as it is. If the owner wants inflows filled
  too, that is a decision to take now, not a bug to find later. Measured: §14.
- **One answer is one payee.** Casa has **60 groups of near-duplicate payee
  names** (e.g. `Dl *Uberrides` / `DL *UberRides` / `DL*UberRides`; `Pix enviado
  Gabriele Aparecida do Nascimento Cardoso` in three casings). An answer on one
  of them does not touch the rows of the others. That is the merge problem
  (`budget-dykz`), and this design does not paper over it.

Cap: one step fills at most `ANSWER_APPLY_MAX = 1000` rows (the same cap
`budget_transfers_assign` uses), and reports `remaining` when there are more. The
busiest payee in Casa has 36 waiting rows, so the cap is a guard, not a workflow.

## 5. "Set by hand": the fact, not a guess

There is **no provenance on `public.transactions`** - no `updated_at`, no
`edited_by`, nothing. Verified against the live schema; the only timestamp is
`created_at`. So the design uses facts the database already holds:

1. A waiting row has `category_id IS NULL`. Nobody set a category on it. It is
   free for the answer to fill.
2. A row the answer filled is recorded: the ledger says which step filled it, and
   the step says which category it wrote.
3. Therefore **"still as the answer left it"** is `t.category_id = a.category_id`
   for its step `a`, and **"set by hand"** is anything else: a category that is
   not null and is not the one the answer wrote.

That is the whole rule. No timestamps, no new column, no heuristic about who was
typing. It gives the owner's requirement directly: *a row the person set by hand
is never overwritten*, because its category differs from what the step wrote (or
it was never free in the first place).

The transfer half needs nothing new either: budget-dldp's
`transfer_assignment_rows` already stores `prev_mark` and `prev_hint_account_id`
per row, and the link record stores `prev_payee_id` / `prev_category_id`.

## 6. Setting, changing and clearing - one operation, one transaction

`budget_payees_set_answer` does all of it inside `withTransaction`:

1. **Validate.** The category must be live and assignable in this budget; the
   account must be a live, open, on-budget account of this budget. A payee that
   *is* a transfer payee (`transfer_account_id` set) takes no answer: 409.
2. **Re-open what the previous answer filled.** Find the payee's live (not
   undone) apply records; for rows that still hold exactly that step's category,
   set `category_id = NULL`. Rows whose category differs were set by hand after
   the fact and are left alone.
3. **Write the answer** on the payee (and `NULL` out the other kind's column, so
   the pair can never hold two answers).
4. **Apply it.**
   - category answer: `UPDATE transactions SET category_id = C` over the waiting
     rows of §4, at most the cap.
   - transfer answer: the existing `assignTransfers` (budget-dldp) - link each
     row to a free counterpart in A where one exists, write a `transfer_hints`
     row pointing at A where none does. **Never a created row** (§8).
5. **Record one step** in `transfer_assignments` (one row: the payee, the
   category or the account, when, by whom) with one `transfer_assignment_rows`
   row per touched transaction carrying `prev_category_id`.
6. **Return** `{ answer, filled, reopened, skipped, remaining, assignment_id }`.
   `skipped` is a count by reason (`hand_set`, `split`, `already_transfer`,
   `closed_account`) so the client can say "28 filled, 2 left as you set them".

Clearing an answer (`answer: null`) runs steps 2, 3, 5 and 6 only: rows the
answer filled go back to waiting; hand-set rows stay.

Setting the same answer twice is harmless: step 2 re-opens, step 4 re-fills, and
the new record supersedes the old one.

## 7. Rows that arrive later

- **Import and bank sync.** The payee is resolved first (renaming rules, transfer
  payees - unchanged). Then: a category answer sets `category_id` on the row as
  it is inserted (`answerCategoryForPayee`, replacing today's mode-driven
  `suggestedCategoryForPayee` at `transaction-update.ts` and the import path); a
  transfer answer writes a `transfer_hints` row for account A and leaves the row
  for the Transfers tab to confirm.
- These rows are **not** recorded in the ledger. They were born with the answer
  and have no previous value to put back: "undo" for them is changing the answer,
  or editing the row. The ledger stays a record of steps the person took.
- Nothing is written to the sync shadow: `category_id` is not part of the shadow
  payload, and a category answer never touches `payee_id`, so an answer can never
  make a later re-sync see an edited row.

## 8. Mirrors: what is removed

The base must not create rows the person did not ask for. Removed from `12d193f`
/ `01d10a7`:

- `PlannedMirror` and the `fresh` set in `planTransfers`, `mirrorable()`
  (`api/src/budget/domain/transfer-matcher.ts`)
- the `plan.mirrors` loop in `linkTransfers` (`transfer-links.ts:168-175`) - the
  one that invented the other side of a transfer for freshly imported rows
- silent adoption: `adoptBankRowsForMirrors`, `oneToOne`, and
  `store.listAdoptableMirrors` (the "a real bank row showed up, swap it for the
  invented one" pass)
- the `transferByRule` flag and the `freshHinted` plumbing that fed them
  (`budget/ledger.ts`, `domain/transactions.ts`, `connections/sync.ts:582,665,870`,
  `budget/routes/transactions.ts:353,422,436`)
- the tests that asserted those behaviours

**Kept**: `linkMirror` on the person's own action (`transfer-links.ts:390`,
`method='user'`) - when the person says "this row is a transfer with A" and A has
no matching row, the other side is created because they asked. Dev database: all
11 `created_mirror` links are `method='user'`; the matcher's path has never made
one.

So nothing existing changes meaning: `transfer_hints` is empty and the three
`transfer_assignments` records are all already undone.

## 9. Migration 0138 (additive)

```sql
-- 0138 · The payee answer (budget-oe8f).
alter table public.transfer_assignments
  add column if not exists payee_id uuid references public.payees(id) on delete cascade,
  add column if not exists category_id uuid references public.categories(id) on delete set null;
alter table public.transfer_assignments alter column account_id drop not null;
alter table public.transfer_assignment_rows
  add column if not exists prev_category_id uuid;
update public.payees
   set transfer_rule = null, transfer_rule_account_id = null
 where transfer_rule is not null
   and (transfer_rule <> 'account' or transfer_rule_account_id is null);
```

No CHECK constraint (correction B, §2). No column dropped, no enum value removed,
nothing renamed: an old api pod keeps working against this schema. Probe in
`MIGRATION_SIGNATURES`: `column:public.transfer_assignments.category_id`.

One line is not purely additive: `alter column account_id drop not null`, needed
because a category step has no account. It only relaxes a constraint - no data is
rewritten, no column is dropped, and 0137's own header records that nothing else
reads these two tables. The final `update` is cosmetic (the reader already ignores
a rule with no account); it keeps the column honest.

The file is `if exists` / `if not exists` throughout, so a self-healing re-run is
a no-op. It will be tried on a throwaway `budgetnew_test_*` database before it is
run on `budgetnew_dev`.

## 10. Undo

The step the operation returns is taken back by the endpoint that already exists:
`budget_transfers_assignment_undo` (extended for the category kind - for each row
that still holds the step's category, put `prev_category_id` back), and
`budget_transfers_assignments_list` lists both kinds, so budget-dldp's "Assigned"
list shows "Groceries · 28 rows · Undo" beside "Nubank · 12 rows · Undo". Rows the
person edited after the step are reported as skipped, not reverted.

Undoing a step does **not** clear the answer - the answer is the standing
instruction; the step is one application of it. Clearing it is `set_answer(null)`.

## 11. Backups, the production copy, and fresh start (correction C)

The premise that "old backups hold `categorization_mode` and transfer rules" is
false. Checked, with the code:

- **`budget_export` carries exactly one payee column, `name`.**
  `exportPayees` (`api/src/budget/store/export.ts:76`) is
  `SELECT name FROM payees WHERE ... AND transfer_account_id IS NULL`, and the
  output schema is `payees: z.array(z.string())`
  (`shared/src/contracts/budget/outputs.ts:690`). No answer column has ever left
  the process. **Old shape and new shape are identical; nothing to change.**
- **`budget_restore` has no `payees` key at all.** `restorePayloadShape`
  (`shared/src/contracts/budget/schemas.ts:246`) never declares one, and zod
  strips unknown keys before the handler runs (`routes/budget-restore.ts:78` parses, then
  `upgradeRestorePayload`), which is why a full export document restores today
  with a 201. Payees are recreated from the transaction stream with
  `(id, budget_id, name)` only (`store/restore.ts:219-222`), so every restored payee
  lands with **no answer** - `default_category_id` null, `transfer_rule` null -
  which is the correct neutral state under the new model. Old payloads and new
  payloads behave the same; `upgradeRestorePayload` gains no branch (it cannot:
  the field it would read does not exist in the payload).
  One piece already understands the answer and keeps working unchanged: a
  plan-only restore re-points `payees.default_category_id` by (group, category)
  name through `CATEGORY_LINK_TABLES` (`store/restore.ts:47-53`) - that is the
  category answer surviving a plan swap, which is exactly what we want.
- **`api/scripts/import-prod` needs no change.** `allowlist.ts:224-245` is a
  *schema* contract, and this design drops no column, so `contractDrift` stays
  empty and the copy keeps carrying the (now dead) values verbatim. The one real
  hazard is the HTTP path: `map.ts:458` writes
  `categorization_mode: p.categorization_mode` with no fallback, and a NULL would
  violate `categorization_mode text not null`. Correction A keeps that field on
  the wire (derived, §13), so the hazard does not arise; if the field is ever
  dropped from the row, the fix is one line (`?? 'auto'`, or drop the key -
  `sink.ts:242` builds the INSERT column list from the row's keys).
- **Fresh start loses answers today - fixed here.** `copyBudgetForFreshStart`
  (`api/src/budget/store/budgets.ts:124-138`) copies `categorization_mode` but
  not `default_category_id` and not the transfer-rule columns, so under the new
  model duplicating a budget would silently discard every answer. The copy
  carries `default_category_id` (patched through the existing `cat_map`) and
  `transfer_rule` / `transfer_rule_account_id` (through `acc_map`, the same patch
  step that already fixes `payees.transfer_account_id`), and stops copying
  `categorization_mode`.

## 12. Transfer-payee renaming rules go (correction D)

A renaming rule on `Transfer : A` says "imported rows with this bank text are
transfers with A" - the transfer answer in different words, through a different
channel (`planImportedPayee`, `api/src/budget/domain/transactions.ts:198-215`,
which leaves the row on the ordinary payee of the raw text and writes a
`transfer_hints` row). It goes. New assignment steps stop remembering a rule; the
answer is the record.

The two channels are equivalent where it matters, and the design keeps the
stronger half: narrowing is line-for-line the same
(`transfer-matcher.ts:302-303` for a rule vs `:304-305` for a hint), and an
`account` answer is *stronger* than a hint (`fits:310-311` lets it bypass
`pairViolation`). The only thing a hint can do that an answer cannot is trigger
the automatic mirror into an account with no bank connection
(`mirrorable:627-637`) - and §8 removes that for both channels, by decision.

What exists, measured (dev database, 2026-12-16):

- **Exactly one** such rule: `eec7f4c3`, `is` on `Transferência Recebida|YURI
  FREIRE LIMA`, on payee `40936da8` "Transfer : Empresa" → account Empresa
  (`c4e297b3`, checking, on-budget, **no bank connection**). Created today 15:33.
- **`transfer_hints` is empty** (0 rows): nothing stored to migrate. The other
  three rule-created assignments were already undone, their rules deleted.
- The rule's 134 matching live rows are all in Nubank Conta Corrente, all
  reconciled, all uncategorized - and `planApply` skips reconciled rows
  (`rename-apply.ts:78-81`), so the rule has never filled and will never fill one
  of them.

**Conversion (a one-off data step, run and reported, not a migration - one row in
one dev budget):** set the transfer answer `account = Empresa` on the **ordinary**
payee `dad49663` "Transferência Recebida|YURI FREIRE LIMA" - provably the payee
every matching import lands on (`transactions.ts:211-215`; the name index is
case-sensitive) - then delete rule `eec7f4c3` and its legacy
`rename_condition`/`rename_match_type` mirror on `40936da8`.

Two data facts the owner should know before that runs: that bank text has
historically meant **Itaú Conta Corrente 47 times, Empresa twice, and nothing 85
times**, so a standing "always Empresa" answer asserts something the history
contradicts 47:2; and the case-twin payee `d2a2fbb7` (3 rows, same text, different
casing) is not covered by it. Nothing retroactive happens either way - every
matching row is reconciled.

## 13. Released clients: three operations kept as adapters (correction A)

The iOS app shipped today (app-v2026.12.16) and older builds are in people's
hands. Following the repo's precedent (`budget_payees_set_rename_rule`, "kept for
released clients"), these three stay on the wire with their input shapes
unchanged, as thin adapters over `set_answer`, marked as kept in their
descriptions. The new client calls only `set_answer`.

|old call|does|
|---|---|
|`set_categorization` mode `fixed` + `default_category_id`|`set_answer({kind:'category'})`, full apply|
|`set_categorization` mode `never`, or `default_category_id: null`|clears the answer when it is a category; a transfer answer is left alone|
|`set_categorization` mode `auto`|**409 `auto_categorization_removed`** - "Auto-categorization was removed. Choose the category this payee's rows get."|
|`set_categorization` mode `fixed` with no category|400 `category_required`|
|`set_transfer_rule` mode `account` + `account_id`|`set_answer({kind:'transfer'})`, full apply. `apply_to_past` ignored (applying is no longer optional), `no_match` and `wait_days` accepted and ignored|
|`set_transfer_rule` mode `off`|clears the answer when it is a transfer; a category answer is left alone|
|`set_transfer_rule` mode `auto`|**409 `transfer_rule_auto_removed`** - "Name the account this payee transfers with."|
|`set_transfer_rule` mode `never`|**409 `transfer_never_removed`** - "Never a transfer is a per-row choice now; a payee's answer is a category or an account." (0 payees use it today)|
|`transfer_rule_get`|derived from the answer: `mode: 'account'` + `account_id` for a transfer answer, else `mode: 'off'`; `no_match: 'outside'`, `wait_days: 5`, `since: null`, `past_rows` = rows the answer would fill, `linked: 0`|

The payee row keeps the two fields old clients read, **derived from the answer**,
never from the dead column: `categorization_mode` is `'fixed'` when the answer is
a category and `'never'` otherwise (`'auto'` is never returned), and
`default_category_id` is the category answer or null. Same derivation in
`payeeSuggestionSchema` (the add-transaction preselect).

## 14. The two facts the owner asked for

**1. What `categorization_mode = 'auto'` does today.** It runs in exactly three
places, all in the register, none at import: `routes/transactions.ts:76` (adding
a transaction by hand with no category), `transaction-update.ts:138` (editing a
row's payee), and `routes/payee-suggestions.ts:14` (the add-transaction form's
preselect read, `budget_payee_suggestions_get`). Bank sync
(`connections/sync.ts:650` → `insertImportedTransaction`) and the statement-import
loop never call it - they insert the category from the file or none. No feature
flag. In Casa all **84** live hand-made rows are uncategorized today, so `auto`
has filled nothing that survives; the 4,567 imported rows were never its business.
**Deleting it changes nothing after the next bank sync**; it only stops the
register from pre-filling a category when the person adds a row by hand, which
the answer does better. `budget_payee_suggestions_get` stays and now answers with
the payee's answer category (null when the answer is a transfer).

**2. Inflows.** The Categorize queue is outflow-only by construction
(`NEEDS_CATEGORY_BODY = and (${CANDIDATE_OUTFLOW})`, `api/src/categorize/store.ts:417`,
with the comment "Inflows are never the queue's business"), so an uncategorized
inflow is never "waiting" anywhere - Jev's run asks about one only when it looks
like a transfer's other leg. In the budget engine an uncategorized cash inflow is
income: it lands in Ready to Assign (rule R4), so it is not a hole in the plan,
which is why a category answer leaving inflows alone costs nothing.

## 15. What this task does not do

No Transfers tab, no None tab, no Payees page, no duplicates finder (§2, §3, §4
of the brief). The client work here is the data layer only - the RTK Query
endpoint for the new operation - plus the one unavoidable tail: `PayeeDetailPane`
today renders a three-way categorization radio and the transfer-rule controls
(`TransferRuleChoice.tsx`, `useTransferRuleChoice.ts`, `hasLegacyTransferRule`),
whose `auto` and `never` choices now get a 409. They are replaced by a single
answer control (none / category / transfer-with-account) so the running app keeps
working. That is a cutover, not the section-4 design.

## 16. Decisions the owner may want to overturn

1. **Inflows are not filled** by a category answer (§4), because the queue is
   outflow-only (§14).
2. **`transfer_rule='auto'` and `never` are deleted**, not preserved (§3). One
   payee in Casa loses an `auto` rule it had.
3. **The ledger table keeps the name `transfer_assignments`** though it now
   records category answers too (§3), because renaming an applied migration's
   table is unsafe (§9).
4. **A renaming rule is no longer remembered on the transfer payee** when a
   transfer answer is applied (§12); the answer replaces it, and the one existing
   rule is converted to an answer on `dad49663` → Empresa even though that payee's
   history says Itaú 47:2 (§12).
5. **Near-duplicate payees stay separate** (§4): 60 groups in Casa; an answer
   fills one spelling only, until the merge work lands.
6. **The three legacy operations stay on the wire** (§13) and refuse `auto` /
   `never` with a 409 rather than silently mapping them to something else.

## 17. Revision 3: the owner's three changes (these win)

### 17.1 A transfer answer never narrows matching

The transfer answer is **"this payee's rows are transfers"**, plus an OPTIONAL
**default account**, which is only the account the other side would be created
in when the person asks for that. It is not a hint and it does not restrict
pairing: the matcher's existing rules decide which row pairs with which, in ANY
on-budget account.

The number that decided it: payee `dad49663`'s rows were transfers with Itau 47
times and with Empresa twice (§12). An answer that forced Empresa would have
mis-linked 47 rows.

Applying a transfer answer to the payee's waiting rows:

| the row | what happens | counted as |
|---|---|---|
| the matcher gives it a sure counterpart (`unique`, `evidence`, `ordinal`) in any on-budget account | linked to that row, exactly as `linkByUser` does | `linked` |
| the matcher has candidates but cannot choose | stays waiting | `ambiguous` |
| no counterpart at all | stays waiting | `unmatched` |
| a guard refuses it (§17.3) | untouched | `skipped`, with a reason |

Creating the other side is NOT part of the answer. It stays a separate, explicit
request naming the rows and the account - the per-row link-or-create step that
already exists in `domain/transfer-links.ts` - so the owner's click decides it.
The default account is what that request defaults to. The reconciliation flag of
the next task is one column away: it rides on that request, not on the answer.

This replaces §1's "transfer with account A" wording, §4's rule-matching for
transfers and §7's rule-at-import behaviour: an imported row of a payee with a
transfer answer is linked when the matcher finds its counterpart, and otherwise
waits in the Transfers section with the default account offered. No mirror is
ever created by a rule (§8 stands, and is now the only behaviour).

`TransferRule` as the matcher knows it (mode/account/no_match/wait_days/since)
stops being read: `coveringRule`, the `rule` match basis, `transferByRule` and
`PlannedMirror` go with the mirror machinery.

### 17.2 Released clients map, they do not get a 409

`budget_payees_set_categorization` (adapter, always 200):

| sent | meaning now |
|---|---|
| `fixed` + a category | set the category answer to it |
| `fixed` + null, `auto`, `never` | clear the category answer |

`auto` meant "no fixed category", which is "no answer": clearing it is what the
old call did to the payee's fixed category, so an old build keeps working.

`budget_payees_set_transfer_rule` (adapter):

| sent | meaning now |
|---|---|
| `auto` | transfer answer, no default account |
| `account` + id | transfer answer, default account = id |
| `off` | clear the transfer answer |
| `never` | 409 `transfer_never_gone` |

`never` is the only refusal left, and it is refused because it has no meaning in
the new model: it was a per-payee suppression of transfer SUGGESTIONS
(`considered()`, `transfer-matcher.ts:289`), not an answer, and the new model has
one answer per payee and per-row refusals (`transfer_marks` 'dismissed'), which
stay. A category answer suppresses the same suggestions as a side effect (a
categorized row is not a candidate). **Casa has zero payees with `never`**
(1 `auto`, 1447 null), so nothing in the owner's data loses a suppression.

`budget_payees_transfer_rule_get` keeps its shape: `auto` for a transfer answer
with no default account, `account` + id for one with it, `off` otherwise.

### 17.3 The apply fills what Categorize and the transfer suggestions show

Reconciled is NOT a guard. The "apply skips reconciled rows" line in revision 2
was about `domain/rename-apply.ts:226` (`frozen`), which is the renaming-rule
path; the answer apply does not copy it. The owner's 2458 uncategorized rows and
111 transfers are mostly reconciled bank rows and the Categorize page answers
them today, so the answer must answer them too.

The apply reuses the guards of the paths that already accept and link, and
counts whatever they refuse as `skipped` with a reason:

| answer | guard it must pass | where that guard lives |
|---|---|---|
| category | the queue's own rule: live, not upcoming, still uncategorized, not a transfer by pointer or payee, and an outflow | `NEEDS_CATEGORY_WHERE` + `CANDIDATE_OUTFLOW`, `categorize/store.ts`, through `stillNeedsCategory` (`decision-store.ts:149`) |
| transfer | the row is still a live candidate and its pair is still open: no 'dismissed' mark, no refusal, counterpart free, within the window | `TRANSFER_PAIR_OPEN` / `TRANSFER_OPEN_FOR_ROW`, through `stillTransferable` (`decision-store.ts:172`) |
| transfer | the person's claim on the row: not already linked, not claimed twice, on budget | `claimRow` (`transfer-links.ts:305`) |
| transfer | the pair itself: equal and opposite, different accounts, within `MAX_TRANSFER_DAYS_APART`, both live | `pairViolation` (`transfer-matcher.ts`) |

Skip reasons are the ones those paths already speak: `category_changed`,
`upcoming`, `skipped`, `not_found`, plus `already_linked` and `ambiguous` for
transfers. The counts come back in the operation's result (§6) and are what the
undo reads (§10).

### 17.4 The one-off data step (after the tests pass)

Payee `dad49663` ("Pix enviado Yuri freire lima") gets a transfer answer with
default account Empresa, run against `budgetnew_dev` and reported: rows linked,
rows left waiting (ambiguous and unmatched separately). No other side is created
for the unmatched rows - that is the owner's click. The legacy renaming rule on
the transfer payee and its column mirror are deleted in the same step (§12).

### 17.5 What 0138 does under this revision

The stored shape is: **a transfer answer is `payees.transfer_rule = 'account'`;
its default account is `transfer_rule_account_id`, which may be null.** So the
data normalisation in §9 changes - `auto` is not cleared, it is an answer with no
default account (§17.1):

```sql
update public.payees set transfer_rule = 'account' where transfer_rule = 'auto';
update public.payees
   set transfer_rule = null, transfer_rule_account_id = null
 where transfer_rule = 'never';
```

The rest of 0138 is unchanged: the two new columns on `transfer_assignments`,
`prev_category_id` on `transfer_assignment_rows`, `account_id` made nullable, no
CHECK constraint, probe `column:public.transfer_assignments.category_id`.
