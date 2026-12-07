---
title: "Payees clean-up: Jev suggests payee categories and duplicate groups, DeepSeek writes the clean name, merge keeps old names"
date: 2026-12-04
description: A Categorize-style accept/skip queue on the Payees page. Jev (choice-only) suggests one category per payee and says which payees are the same place; a small DeepSeek model on the same OpenRouter key writes one readable name per group; accepting merges the group and keeps every old name as an editable "is" renaming rule, so future bank rows land on the merged payee.
tags: [payees, categorize, jev, deepseek, openrouter, merge, rename-rules, budget-acr0, budget-qdcx, budget-5a5u, budget-wx5q]
---

# Payees clean-up with Jev and DeepSeek

Tasks: epic `budget-acr0`; `budget-qdcx` (category per payee), `budget-5a5u` (duplicates, merge
keeps names), `budget-wx5q` (pick the naming model; scope changed 2026-12-04: no offline
comparison, pick one real DeepSeek id). Read first: `AGENTS.md`, `docs/architecture.md`
("Category suggestions", "Categorize page"), `docs/decisions.md` ("Category suggestions engine
(budget-fvtx)" :1955, "Renaming rules assign the payee (budget-mkrt)" :2212, "Manage Payees:
transfer payees and several renaming rules (budget-p8td)" :2498).

## What the person sees (plain words)

- The Payees page gets a **Clean up** tab next to the list. It has two queues, one card at a
  time or as a list, with Accept / Skip on each, like Categorize.
- **Categories.** "Padaria Pão Quente: 14 rows without a category. Jev suggests Food / Groceries
  (92%)." Accept: the payee is set to always use that category, and its 14 uncategorized rows get
  it now (one Undo puts them back). Rows that already have a category are not touched. You can
  pick another of the top 3 suggestions, or any category, before accepting.
- **Same place.** "These look like the same payee: `PAG*JoseDaSilva` (3 rows), `Pix enviado JOSE
  DA SILVA 12/03` (1 row). Name: **José da Silva**" (the name field is editable). Accept: one
  payee called "José da Silva" keeps every row; the old names are listed under it as
  **alternative names** (the Renaming card's "is" rules). You can edit or remove each one there.
  Future bank rows called by any old name land on José da Silva.
- Skip removes the card and it does not come back until the payee changes (new name, new
  rows of a new kind). Nothing is applied without a click or key.
- A **Find suggestions** button starts a background run (progress bar, like Categorize's Run).
  It needs the same Jev key as Categorize; without one the card says why and links to the key
  screen.
- Transfer payees ("Transfer : Itaú CC") never appear in either queue and are never merged or
  renamed.
- Merging is not undoable as one step (the confirm says so); each old name stays visible and
  removable, and a wrong merge is fixed by moving rows back with the register's payee field.
- Fixed today as a side effect: merging two payees by hand (the existing Merge button) now also
  keeps the old name as an alternative name. Before, the old name was lost and future bank rows
  with it went to the deleted payee, which is invisible.

## Facts verified in the code (2026-12-04)

- Jev call: `api/src/jev/call.ts` `classifyTransaction` posts to
  `https://openrouter.ai/api/alpha/decisions` with `fetch`; model `typesafe/jev-1.13`; one
  `state` + `questions.category` of `type: 'choice'`; returns probabilities per option. There is
  no OpenRouter client object: the "client" is that `fetch` plus `kindOfStatus`, `redactKey`,
  `JevFailure`, 15 s timeout.
- Key: `api/src/jev/keys.ts` `resolveJevKey(db, ownerUserId)` = owner's sealed key, else
  `JEV_API_KEY` when feature `shared-jev-key` is on. It is an OpenRouter key, so it can call
  `/api/v1/chat/completions` too. Run-time resolution goes through `budgetOwnerId`
  (`api/src/categorize/run-store.ts:423`).
- Merge today: `api/src/budget/routes/payees.ts:210` (`payeesMerge`) moves live transactions
  (`movePayeeTransactions`), soft-deletes the source (`markPayeeDeleted`), moves the source's
  renaming rules (`rulesStore.moveRules`). The source NAME is not kept anywhere.
- Bug that follows: `upsertPayee` (`api/src/budget/domain/transactions.ts:64`) is
  `INSERT ... ON CONFLICT (budget_id, name) DO UPDATE` and does not check `deleted`, so a bank
  row whose text equals a merged payee's old name resolves to the soft-deleted payee. A matching
  renaming rule is applied before the upsert (`createImportPayeeResolver`,
  `api/src/budget/ledger.ts:79`), so an `is` rule on the target fixes it.
- `copyFormerNames` / `recordFormerName` (`api/src/budget/store/transfer-payees.ts:210-235`)
  write `transfer_payee_former_names` (0118). Only `absorbPayee` (repair) calls them, and the
  only reader is `isFormerName` in `api/src/budget/domain/edited-payee.ts:69`, which treats a
  stale client edit on a TRANSFER row as "unchanged". It never routes imports. So it is not the
  mechanism for alternative names; the matching mechanism is `payee_renaming_rules` (0121), which
  the Renaming card already lists, edits and removes. We extend merge with an `is` rule and leave
  the former-names table alone (no second store of names).
- Payee category: `payees.categorization_mode` (`auto|fixed|never`) + `default_category_id`,
  written by `budget_payees_set_categorization`; read by `suggestedCategoryForPayee`
  (`api/src/budget/domain/categorization.ts`) on register create/edit only. Bank sync inserts rows
  uncategorized on purpose (`api/src/connections/sync.ts` ~:641, "the review flow owns
  categorization"). See open decision 1.
- Reusable Categorize parts: `categorize_run_progress` (0114/0124/0125, keyed by `run_id`, not by
  transaction), jobs ledger (`registerJobType`, `enqueueJob`, `runsForSubjects`), `RunFailure`
  and key-problem mapping in `run.ts`, `assignableCategories` / `payeeHistory` / `startProgress` /
  `bumpProgress` / `failProgress` / `readProgress` in `run-store.ts`, `acceptCategories` and
  `undoAccept` in `decision-store.ts`, `getConfidenceThreshold` in `queue-store.ts`. Client:
  `run.logic.ts`, `RunCard.tsx`, `keys.logic.ts`, `accept.logic.ts`, `undo.logic.ts`.
- Local DB stats were not taken: `container exec budget-postgres psql ...` hung (even
  `select 1`) during planning. Phase 0 takes them.

## Model for names (budget-wx5q)

"DeepSeek 4.1 Flash" exists. From `GET https://openrouter.ai/api/v1/models` on 2026-12-04:

| id | input $/M tokens | output $/M | notes |
|---|---|---|---|
| `deepseek/deepseek-v4.1-flash-1017` | 0.02 | 0.20 | dated snapshot (2026-10-17), served by DeepSeek, `structured_outputs` |
| `deepseek/deepseek-v4.1-flash` | 0.0505 | 0.48 | moving id, `structured_outputs` |

Pick: **`deepseek/deepseek-v4.1-flash-1017`** (pinned, so names do not change under us;
cheapest). One naming call is about 300 input + 20 output tokens, so about $0.00001; 500 groups
cost about half a cent. Calls send `response_format: json_schema {name: string}`,
`temperature: 0`, `max_tokens: 60`, `provider: { data_collection: 'deny' }`. If that leaves no
provider for the snapshot (404/400 "no endpoints"), the call fails with a named kind and the
group keeps its longest member name as a placeholder (never a guess). See open decision 2.

## Reused vs new

| Piece | Reused as is | Extended (Open/Closed) | New |
|---|---|---|---|
| Jev HTTP | `JevFailure`, kinds, `redactKey`, timeout | `call.ts`: extract `postOpenRouter` + `askJevChoice`; `classifyTransaction` becomes a wrapper (same output) | `jev/payee.ts` (`suggestPayeeCategory`, `judgeSamePayees`), `jev/name.ts` (`cleanPayeeName`) |
| Key | `resolveJevKey`, `budgetOwnerId`, run-status key reasons | | |
| Run | jobs ledger, `categorize_run_progress`, `RunFailure`, key/stop mapping | `run.ts` exports `KEY_PROBLEM_REASON`/`stopReason` helpers; `job.ts` registers a 2nd job type; `workflows.ts`/`activities.ts` gain one workflow/activity | `categorize/payee-run.ts`, `payee-run-store.ts` |
| Queue / decisions | `getConfidenceThreshold`, `acceptCategories`, `undoAccept` (past rows) | | `payee-queue-store.ts`, `payee-decision.ts` |
| Merge | `lockLivePayees`, `movePayeeTransactions`, `moveRules`, `insertRule`, `findRuleHolder`, `guardRuleWrite`, `renamePayee`, `findPayeeNameClash` | merge handler body moves to `budget/domain/payee-merge.ts` (`mergePayeeInto`) and also writes the `is` rule; output gains optional fields | |
| Similar names | `normalizeRuleText` | | `shared/src/domain/payee-similarity.ts` (pure) |
| Client | `run.logic`, `keys.logic` guards, `accept.logic`/`undo.logic` patterns, `RenamingCard` (alternative names) | `RunCard` takes copy/handlers props | `features/payees/cleanup/*` |

Not reused: `category_suggestions` / `categorize_attempts` / `categorize_decisions` are keyed by
`transaction_id` (FK, PK); payee answers need their own rows (migrations below). The transaction
queue (`queue-store.ts listQueue`) is not reused; the payee queue is a much smaller read.

## Coordination with the Transfers plan

`.agents/plans/2026-12-04_transfers-own-account-pairing.md` owns migration 0136, adds counterparty
handlers to `api/src/budget/routes/payees.ts` and a `CounterpartiesCard` beside
`TransferPayeeDetail`, and rewrites transfer windows in `categorize/{store,run-store,
transfer-store,decision-store}.ts` (its Phase 6). This plan:

- uses 0137 and 0138 only;
- does not edit `run-store.ts`, `store.ts`, `transfer-store.ts` or `decision-store.ts` bodies (it
  imports their exports; the one export it adds to `run.ts` is new code at the end);
- edits only the merge handler in `payees.ts` (moved to a domain function); rebase over Transfers
  Phase 2 if it lands first, the hunks do not overlap;
- excludes `payees.transfer_account_id IS NOT NULL` and names matching `transferPayeeName` from
  every candidate read, and the merge path keeps `transferPayeeProtected`.

## Phase 0: probes and numbers (budget-wx5q)

No product code. Output goes on `budget-wx5q` with `tk attach --evidence`.

- `api/scripts/payee-cleanup-probe.ts` (scratch script, deleted before finish, or kept under
  `api/scripts/` if it becomes the eval): with the owner's key from `op inject` env only, never
  printed: (a) one Jev call with TWO questions in one `questions` record, to learn whether
  several binary "same place?" questions fit one call; (b) one DeepSeek call with the
  `response_format` and `provider` settings above, on 10 masked pt-BR names.
- Read-only counts on local `budgetnew_dev` (once `container exec` works, or via
  `psql -h localhost -p 55432`): live non-transfer payees, payees with uncategorized outflows,
  candidate pairs from the similarity function.
- **Pass:** both probe answers recorded (multi-question yes/no; DeepSeek returns valid JSON);
  counts recorded; no key in any output. **Fail:** DeepSeek snapshot unreachable with
  `data_collection: deny` -> raise open decision 2 before Phase 3.

## Phase 1: merge keeps old names (budget-5a5u, part 1)

Ships alone; it fixes the deleted-payee bug for the existing Merge button.

- New `api/src/budget/domain/payee-merge.ts`: `mergePayeeInto(client, budgetId, fromId, toId,
  opts?: { rename?: string })`, the body of today's handler plus:
  1. before `markPayeeDeleted`, add an `is` rule `condition = from.name` on `toId` unless a rule
     with that text (case-insensitive, `findRuleHolder`) exists: held by `toId` = done; held by
     another payee = skipped and reported (never moved silently);
  2. with `rename`: clash check (`findPayeeNameClash`). Soft-deleted members keep their names
     (unique index), so when a group member already holds the clean name, the caller makes that
     member the target; any other holder is 409 `payee_name_exists`. Then
     `renamePayee(toId, rename)` and an `is` rule for the target's old name, same as step 1;
  3. `syncLegacyRuleColumns` for both payees (as today).
  Returns `{ merged_transactions, source_deleted, alternative_names_added: string[],
  alternative_names_skipped: {name, holder_payee_id}[] }`.
- `api/src/budget/routes/payees.ts`: `payeesMerge` calls it (handler stays parse/authorise/shape).
- `api/src/budget/index.ts`: export `mergePayeeInto` (categorize imports it via the barrel).
- `shared/src/contracts/budget/outputs.ts` `payeeMergedSchema`: add
  `alternative_names_added: z.array(z.string()).optional()` and
  `alternative_names_skipped: z.array(...).optional()` (optional so released clients are safe).
  Description of `budget_payees_merge` in `shared/src/contracts/budget/payees.ts:116` says the
  old name becomes an "is" renaming rule.
- Client `features/payees/MergePrompt.tsx` + `usePayeeAdmin.ts`: after merge, a toast "Kept
  'X' as an alternative name" (or "'X' is already an alternative name of Y"), en + pt-BR in
  `features/payees/i18n/{en,pt-BR}.ts`. `RenamingCard` already shows and removes the rule; its
  note gets one line: "Alternative names: bank text that is exactly one of these goes to this
  payee."
- `docs/decisions.md`: new section "Merge keeps the old name as an is-rule (budget-5a5u)" (why
  not `transfer_payee_former_names`; the upsert-to-deleted bug).

**Success criteria**
- `cd api && bun test src/budget/routes/payees.test.ts` green with new cases: merge A into B
  creates rule `is A` on B; a later `createImportPayeeResolver(...).resolve('A')` returns B
  (not the deleted A); merge when another payee C already holds `is A` reports it in
  `alternative_names_skipped` and C keeps it; merging into or from a transfer payee is still
  403/409 (`transferPayeeProtected`); removing the rule then resolving 'A' behaves as before.
- `bun test src/catalog-outputs.test.ts src/access.test.ts` green; `task typecheck`, `task lint`.

## Phase 2: Jev call generalised, payee questions (api/src/jev)

- `api/src/jev/call.ts`: extract `postOpenRouter(url, key, body, fetchImpl)` (fetch, timeout,
  redaction, `kindOfStatus`, JSON parse -> `JevFailure` kinds) and `askJevChoice({ key, state,
  questions: Record<string, { instructions, options: JevOption[] }> })` returning per question
  the ranked `{id, p}[]` (only offered ids, `p > 0`) and the answering model.
  `classifyTransaction` keeps its signature and builds its state/question on top; `probeJevKey`
  unchanged.
- New `api/src/jev/payee.ts`:
  - `suggestPayeeCategory({ key, facts: PayeeFacts, options })` -> top 3 (`JEV_TOP`).
    `PayeeFacts`: name, alternative names, up to 5 distinct bank texts, merchant facts of the
    newest row (`merchantPanel`: legal/trade name, CNPJ, CNAE/business category), row count,
    median outflow, `payeeHistory` labels.
  - `judgeSamePayees({ key, anchor: PayeeFacts, candidates: PayeeFacts[] })`: one binary
    question per candidate (`same` / `different`) in one call if Phase 0 said yes, else one call
    per pair. Returns `{ payeeId, pSame }[]`.
- New `api/src/jev/name.ts`: `cleanPayeeName({ key, names, merchant })` -> string, via
  `postOpenRouter('https://openrouter.ai/api/v1/chat/completions', ...)` with model const
  `PAYEE_NAME_MODEL = 'deepseek/deepseek-v4.1-flash-1017'`. Prompt (pt-BR aware): a person's
  name in proper case with accents if obvious ("José da Silva"), a business by its trade name;
  drop processor prefixes (`PAG*`, `PIX ENVIADO`, `IFD*`), dates, ids. Output validated: 1-60
  chars, no newline, not a transfer payee name, else `schema_mismatch`.
- `api/src/jev/index.ts` exports the three.

**Success criteria**
- `cd api && bun test src/jev` green: existing `call.test.ts` unchanged and passing (proves the
  refactor is behaviour-neutral); new tests with a fake `fetchImpl` for each function: happy path,
  refusal, 402 -> `no_credits`, invalid name JSON -> `schema_mismatch`, key never appears in an
  error message.

## Phase 3: the payee run (api/src/categorize, budget-qdcx + budget-5a5u)

- `api/db/migrations/0137_payee_category_suggestions.sql` (additive):
  `public.payee_category_suggestions (payee_id uuid references payees on delete cascade, budget_id
  uuid references budgets on delete cascade, rank smallint 1..3, category_id uuid references
  categories on delete cascade, confidence real 0..1, model text, run_id uuid references
  jobs.job_runs on delete set null, fingerprint text not null, status text not null default
  'pending' check in ('pending','accepted','skipped'), created_at, updated_at, primary key
  (payee_id, rank))`, index `(budget_id, status)`; `budget_revision_bump` constraint trigger
  like 0116.
- `api/db/migrations/0138_payee_duplicate_groups.sql` (additive):
  `public.payee_duplicate_groups (id uuid pk, budget_id, clean_name text, name_model text,
  jev_model text, fingerprint text not null, status text default 'pending' check in
  ('pending','accepted','skipped'), run_id, created_at, updated_at)` and
  `public.payee_duplicate_members (group_id references payee_duplicate_groups on delete cascade,
  payee_id references payees on delete cascade, budget_id, p_same real, primary key (group_id,
  payee_id))`, index on members `(budget_id, payee_id)`; revision trigger on both.
- `api/src/core/migrate.ts` `MIGRATION_SIGNATURES`: `'0137_payee_category_suggestions.sql':
  'table:public.payee_category_suggestions'`, `'0138_payee_duplicate_groups.sql':
  'table:public.payee_duplicate_members'`.
- New `shared/src/domain/payee-similarity.ts` (+ `.test.ts`): `payeeKey(name)` (lowercase,
  strip accents for comparison only, strip processor prefixes and date/number tokens) and
  `candidatePairs(payees, { minScore: 0.5, perPayee: 8 })` (token Jaccard + same-CNPJ/PIX-key
  boost). Pure, zod-free.
- New `api/src/categorize/payee-run-store.ts`: candidate payees for categories (live,
  non-transfer, `categorization_mode <> 'never'`, no `fixed` default yet, at least one row that
  `needsCategory`, no `skipped`/`pending` row with the same fingerprint), facts per payee, the
  name list for pairs, writes (replace pending suggestions; upsert groups by sorted member ids).
  Fingerprint = md5(name | rule count | uncategorized count bucket | history labels).
- New `api/src/categorize/payee-run.ts`: `runPayeeCleanup(pool, { runId, budgetId }, deps)`:
  key via `budgetOwnerId` + `resolveJevKey` (same failures as `runCategorize`), then (1) category
  pass, (2) pairs -> `judgeSamePayees` -> union-find of pairs with `pSame >= threshold`
  (`getConfidenceThreshold`, default 0.8) -> groups of 2..10 -> `cleanPayeeName` per group;
  4 in flight, heartbeat, progress through `startProgress`/`bumpProgress`/`failProgress`, 5
  transient failures in a row stop it, rejected key / no credits stop at once (same rules and
  messages as `run.ts`). Cap: 300 payees and 300 groups per run (`PAYEE_RUN_LIMIT`). Writes
  only its two tables, never a payee or a transaction.
- `api/src/categorize/job.ts`: `CATEGORIZE_PAYEES_JOB = 'categorize_payees_run'`, subject key
  `payees:<budgetId>`, `enqueuePayeeCleanup`. `workflows.ts`: `categorizePayeesRun`; re-export
  in `api/src/jobs/workflows/index.ts`; `activities.ts`: `payeeCleanup` activity.
- `api/src/categorize/run.ts`: export the key-problem/stop mapping it already has (no behaviour
  change) so `payee-run.ts` does not copy it.

**Success criteria**
- Migrations run twice on a fresh `budgetnew_test_*` DB with no change the second time;
  `bun test src/core/migrate*.test.ts` green.
- `bun test src/categorize/payee-run.test.ts` (new, fake Jev/DeepSeek via deps) green: transfer
  payees never asked; a `never` payee never asked; second run with nothing changed asks nothing;
  a skipped payee is not re-asked until its fingerprint changes; 402 stops the run with
  `no_credits` and writes nothing for the current payee; groups never include a transfer payee.
- `bun test shared` green with the similarity tests (fixtures: `PAG*JoseDaSilva` ~ `Pix enviado
  JOSE DA SILVA 12/03`; `Padaria Pão Quente` !~ `Padaria Central`).

## Phase 4: contracts, routes, accept/skip

- New `shared/src/contracts/categorize/payees.ts` (exported from
  `shared/src/contracts/categorize/index.ts`; catalog already spreads that barrel), row schemas
  in `categorize/outputs.ts`, a `payees.test.ts` next to it:
  - `categorize_payees_run_start` POST `/categorize/payees/run` `{budget_id}` -> run status
    (same shape as `categorizeRunStatusSchema`, so client `run.logic` works), `EXPOSE_NO_MCP`.
  - `categorize_payees_run_status` GET `/categorize/payees/run`, read, `EXPOSE_ALL`.
  - `categorize_payees_queue` GET `/categorize/payees/queue` `{budget_id, limit, offset}` ->
    `{ categories: {payee_id, name, uncategorized_count, uncategorized_total (milliunits),
    suggestions: {category_id, label, confidence}[]}[], groups: {group_id, clean_name,
    members: {payee_id, name, transaction_count}[], target_payee_id}[], counts }`, read.
  - `categorize_payees_accept_category` POST `/categorize/payees/:payee_id/accept`
    `{budget_id, category_id}` -> `{payee_id, filed: number, undo_items}`; sets
    `fixed` + default via `setPayeeCategorization`, files the payee's needs-category rows through
    `acceptCategories` (so `categorize_undo` reverses them), marks the suggestion accepted.
  - `categorize_payees_accept_group` POST `/categorize/payees/groups/:group_id/accept`
    `{budget_id, name, payee_ids, target_payee_id}` -> merge result (Phase 1 shape plus
    `merged_payees`); refuses `payee_ids` that differ from the stored members (409
    `payee_group_changed`), one transaction, `mergePayeeInto` per member, rename on the last.
  - `categorize_payees_skip` POST `/categorize/payees/skip` `{budget_id, payee_id} | {budget_id,
    group_id}` -> `z.null()` (204).
  Every `:id` re-scoped by `budget_id` in SQL; errors via `HttpError` with codes; new codes get
  en + pt-BR in `shared/src/i18n/errors/{en,pt-BR}.ts`.
- New `api/src/categorize/payee-routes.ts` (`implement` + `mountOperations`), mounted from
  `api/src/categorize/router.ts`; SQL only in `payee-queue-store.ts` / `payee-decision.ts`.
- `api/src/access.test.ts`: samples for `:payee_id` and `:group_id`;
  `api/src/catalog-outputs.test.ts`: samples for the two reads.

**Success criteria**
- `cd api && BUDGET_REQUIRE_TEST_DB=1 bun test src/categorize src/access.test.ts
  src/catalog-outputs.test.ts` green, including: accept category on a payee of another budget ->
  404; accept files N rows and `categorize_undo` with `undo_items` restores them; a group accept
  with a transfer payee id -> 409; group accept leaves one live payee named `name`, every old
  name an `is` rule on it, members soft-deleted; skip hides the card from the next queue read.
- `bun run` of the generated CLI lists the new operations (catalog), MCP exposes only reads +
  accept/skip.

## Phase 5: client, Clean up on the Payees page

Files under `client/src/features/payees/cleanup/` (screen pieces small, logic pure):

- `client/src/budget/data/api/payees.ts`: six endpoints (`injectEndpoints`, `contractRequest`,
  types `z.infer` / `OperationOutput`), tag `PayeeCleanup` + invalidate `Payees`, `Categorize`
  and register tags on accept; re-exported from `client/src/budget/data/api.ts`.
- `cleanup/CleanupPane.tsx` (tab body), `CategoryCard.tsx`, `GroupCard.tsx` (editable name,
  member list with counts, target choice), `useCleanupQueue.ts` (queue + optimistic hide/restore,
  mirrors `categorize/accept.logic.ts` reducers by importing nothing from that feature: the
  generic reducer moves to `client/src/ui/optimisticQueue.logic.ts` if both need it, with its
  test), `useCleanupKeys.ts` (A accept, S skip, 1-3 pick, using the key-target guards; those
  guards move from `categorize/keys.logic.ts` to `client/src/ui/keyTargets.ts`, categorize
  re-imports them), `cleanup.logic.ts` + test (card order, labels, name validation).
- Run card: `features/categorize/RunCard.tsx` gains `copy` and `onStart` props (defaults keep
  Categorize as is) and is exported from `@/features/categorize`; payees passes its own strings.
- `ManagePayeesScreen.tsx`: a two-tab header (Payees / Clean up, count badge). Keep the screen
  under ~600 lines (it is 843 per decisions :1114; the tab body lives in `cleanup/`).
- i18n: `features/payees/i18n/{en,pt-BR}.ts` (`cleanup.*`), manifests in `client/i18n-enforced/`
  per `docs/i18n.md`; "Jev" and model names are do-not-translate.

**Success criteria**
- `cd client && bunx tsc --noEmit && bunx eslint . && bun test` green (`architecture.test.ts`:
  no cycles; new `*.logic.test.ts` pass).
- Web screenshots on `budget-qdcx` / `budget-5a5u` (`task run`, web :8091, local DB): a category
  card before/after accept; a group card before/after accept, then the Renaming card showing the
  old names; the same in pt-BR.

## Phase 6: docs and release notes

- `docs/architecture.md`: "Payee clean-up" bullet under api/ (run, tables, routes) and client/.
- `docs/decisions.md`: "Payee clean-up queue (budget-acr0)": why separate tables, model id and
  price, data policy flag, threshold reuse, no merge undo.

**Success criteria:** docs updated in the same branch; `task typecheck lint test` green.

## Definition of done

1. `task typecheck`, `task lint`, `task test` green (api with `BUDGET_REQUIRE_TEST_DB=1`);
   `task test:e2e` green.
2. Existing Merge keeps the source name as an `is` rule; an import of that exact text lands on
   the target (test in Phase 1).
3. Categories queue: accept sets `fixed` + default and files the payee's uncategorized rows;
   Undo restores them (test + screenshot).
4. Groups queue: accept leaves one payee with the clean name, the old names as removable rules;
   transfer payees never in a group (tests).
5. One OpenRouter key path: `grep -rn "openrouter.ai" api/src` finds URLs only in
   `api/src/jev/`; both Jev and DeepSeek calls go through `postOpenRouter`.
6. Model id `deepseek/deepseek-v4.1-flash-1017` (or the decision-2 fallback) in one constant;
   price recorded in `docs/decisions.md`.
7. Nothing ran against production; no DB writes outside `budgetnew_test*` / `budgetnew_dev`.
8. Screenshots attached; `tk finish` per task.

## Risks

- **Personal names leave the budget.** Payee names include people's names and PIX keys. Jev
  already receives them; DeepSeek is a new recipient. Mitigation: `data_collection: 'deny'`,
  send names and merchant facts only (no amounts, no CPF/CNPJ digits), decision 2.
- **Wrong merges are costly.** No one-step undo. Mitigation: groups need `pSame >= threshold`
  for every edge (not only transitively: a member joins only if it is linked to at least half
  the group), max 10 members, confirm shows every member and row count, old names stay visible.
- **Alternative name removed later.** If the person removes an `is` rule, rows with that exact
  text resolve to the soft-deleted payee again (the upsert bug). Follow-up `tk q`: make
  `upsertPayee` skip deleted payees (needs a decision on name uniqueness; out of scope here).
- **`is` rules only match exact text.** "Pix enviado JOSE DA SILVA 15/04" next month is a new
  text and lands as a new payee; the next run groups it again. A pattern suggestion
  (`starts with "Pix enviado JOSE DA SILVA"`) is a follow-up, not in this plan.
- **Rule collisions.** The exact index is budget-wide; an old name another payee already holds
  as a rule is reported, not moved.
- **Jev multi-question support unknown** (Phase 0 decides; fallback = one call per pair, more
  calls, capped by `PAYEE_RUN_LIMIT`).
- **Conflicts with the Transfers plan** in `payees.ts` and categorize files (see Coordination).
- **Released iOS client** parses merge output; new fields are optional and additive.

## Decided (2026-12-04, the person in the Inbox)

1. Future bank rows of a payee set to "always this category" are **filed automatically**: bank sync and statement import set the category (also for payees already set that way today).
2. Payee names, including people's names, **may be sent** to `deepseek/deepseek-v4.1-flash-1017` (DeepSeek-served) through OpenRouter with "do not keep my data" set.
