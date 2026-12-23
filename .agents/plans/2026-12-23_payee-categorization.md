---
title: Classify payees once
date: 2026-12-23
description: Store resolved payees on write and batch historical updates in Temporal.
tags: [payees, categorize, jev, temporal]
---
# Classify payees once

1. **Resolve identity on write.** Reuse transactions.payee_id. Extend api/src/budget/domain/transactions.ts and edited-payee.ts across sync, import, create, repeat and edit. Respect explicit links and transfer protections. Match original bank text and metadata using existing precedence, contains and shared/domain/metadata-match regex. Flag conflicting owners. Otherwise resolve or create by exact name. Count missing identities separately. Preserve raw descriptions.

2. **Read the stored payee.** Populate transaction.payee with a budget-scoped join for display, search, filters and grouping. Check existing indexes and EXPLAIN ANALYZE before adding a partial (budget_id, payee_id, id) index for eligible rows. No rule evaluation or extra queries per row on reads.

3. **Classify unanswered payees.** Replace the per-transaction loop in api/src/categorize/run.ts. Send Jev aliases, aggregate history, permitted merchant facts and all live assignable categories with group names. Above 255 options, compare bounded sets then finalists. Validate IDs and cache by budget, payee and input revision. Keep existing retry and credential handling. Low confidence or failure leaves the payee available for manual selection.

4. **Save the answer and rules.** Extend the existing payee answer operation via shared contracts, budget routes and RTK Query. On confirmation atomically save the category, missing exact rules for approved aliases and durable job intent. Show Answer and Renaming in Payees. Preview broader rules and collisions. New matches inherit the live category immediately without Jev. Apply changes to uncategorized history and future matches only. Preserve manual edits, existing categories, splits and transfers. Clearing stops future assignment.

5. **Review merges in Payee.** Shortlist same-budget candidates by normalized names and merchant IDs. Ask Jev to rank with reasons. Show survivor, aliases, counts and conflicting answers. Require confirmation and explicit conflict resolution. Remember rejected pairs until evidence changes. Reuse payeesMergeMany, import locking and payeesMergeUndo. Keep source names as exact rules. Undo only unchanged links, rules and assignments.

6. **Batch in Temporal.** Extend categorize/workflows.ts and activities.ts for suggestions, backfill, rule replay and merges. Retry dispatch from durable intent. Deduplicate by budget, operation and revision. Use keyset batches, cached rules, checkpoints and progress counts. Recheck ownership and eligibility on write. Keep merges atomic in an idempotent activity with a recorded result. Refresh ledger, queue and payee caches after completion.

7. **Replace the queue.** In client/src/features/categorize show Transactions, Payee and Transfers. Transactions has one row per payee with count, suggestion and picker. Keep transfer review. Remove One by one, None and Bundles labels, routes, shortcuts, obsolete hooks, tests, strings, transaction suggestion contracts and jobs. Update links, catalog samples, English and pt-BR.

8. **Migrate and verify.** Add forward SQL migrations. Dry-run by budget, compare counts and review conflicts before replay. Drain old workflows before retiring storage. Support rollback through revision-checked audit records. Test budget isolation, metadata and regex parity, concurrent imports, retries, stale answers, deleted categories, over 255 categories and merge undo. Run task typecheck, task lint, task test and task test:e2e. On web and iOS merge 12 Uber payments with 6 aliases. Import a 19th and verify Uber and Transporte without another Jev call.


## Accounts and all manual entry points

AccountsScreen.tsx:326 and useRegisterSelection.ts:87 already support bulk categorization via one mutation per selected row. routes/transactions.ts and domain/transaction-update.ts read defaults but do not teach them on ordinary manual writes.

Add one shared server-side first-assignment check after resolving the final payee, in the same transaction as the edit. Cover manual create, inline, menu, mobile, multi-select, CLI and MCP. Distinguish explicit choices from copied, suggested, imported, scheduled, undo and automatic values. Exclude clears, splits and transfers. Lock by budget and payee. Track prior association even after clearing or category deletion. Seed from existing answers and reliable history, leaving uncertain cases for explicit review.

For each never-classified payee, the first explicit category sets its default. Later edits affect selected transactions only. Only deliberate payee-level edits replace a default. Ordinary edits leave unselected history alone. Protect exceptions from replay. For large selections extend the shared operations with a bounded batch edit, grouping by resolved payee, locking in stable order and reporting skipped rows. Contradictory choices in one batch require explicit review. Test two simultaneous first edits, a cleared default, a mixed selection and the next import for each payee.
