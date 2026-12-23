---
title: Merge and categorize payees
date: 2026-12-23
description: One Categorize page where people and Jev propose merges with a category.
tags: [payees, categorize, jev, temporal]
---

# Merge and categorize payees

Categorize is one budget-wide queue for payees without a category. Use every eligible uncategorized payment across all accounts and dates. The active month, account, search and visible page never limit matching. A payment selected in Transactions supplies evidence for a rule. The server computes the full match set independently. Transfers has its own page.

1. **One page.** Replace the segmented views in client/src/features/categorize with one list of unclassified payees and proposed groups and one merge form. Remove legacy queue routes, shortcuts, labels and unused hooks. Move transfer review to a separate Transfers page. Update English and pt-BR. Keep unmatched payees visible even without Jev suggestions. Use the same group editor for all drafts.
2. **One draft format.** New group and Jev suggestions use the same shared contract, editor and server preview. Choose the surviving payee and display name, matching rules and category. Jev proposes values using eligible payees and live categories. The person can edit or reject them. No model-only matching or automatic merges.
3. **Preview before confirming.** Use shared/src/domain/payee-rule-match.ts for exact, prefix, suffix, contains and metadata expressions including regex. Show distinct payees, counts, totals by currency, sample bank text, protected rows and category conflicts. Require a current preview and a live category. Merge distinct payees or create a new target inline for a matching subset of one payee. For partial matches move only matching payments to the target. Keep the source payee, unmatched rows and remaining rules intact. Use weighted evaluation to resolve overlaps and protect transfers.
4. **Merge and categorize.** Under the budget import lock save the survivor, approved rules, category and durable job intent atomically. Reuse payeesMergeMany only when all affected records can move safely. Otherwise extend rename-apply for a scoped move. Assign the winning payee and category to every eligible match in the confirmed preview. Preserve original descriptions. By default skip already categorized payments, including manual exceptions. Leave nonmatches in the queue. New imports inherit the applicable default on write. Read the stored transactions.payee_id relationship for ledger display and grouping.
5. **Run batches in Temporal.** Generate requested Jev drafts, large previews and rule updates through idempotent activities. Revalidate revisions, checkpoint progress, refresh affected views and extend payeesMergeUndo to restore unchanged links, rules and categories. Keep separate dismisses the proposal without ledger changes.
6. **Verify.** Two distinct payees UBER *TRIP and UBER *TIP total six payments and R$ 100,00. Both draft sources must preview identical results. Merge into Uber with Transport, then verify a future matching import without Jev. Test inline creation from one source, rejection of category-only changes, stale previews, overlapping rules, manual overrides, budget isolation, retries and undo. Run package checks and web and iOS flow tests during implementation.

Keep raw Pluggy metadata on the Budget server. Resolve rules there. On explicit request only, send Jev through OpenRouter all transaction and payee facts for the candidates, including raw Pluggy metadata, identifiers, bank text, memos, accounts, history and available categories. Keep credentials and unrelated budgets out of the payload. Never trigger Jev on sync, navigation or draft edits. Verify that a rule matching 5 of 18 uncategorized payments moves and categorizes those 5, leaving 13 unresolved with the source.

## Jev has two jobs in one merge

One explicit Ask Jev action returns each suggested group with its editable category and proposed rule weights together, as in the mockups. No second tap is required. Use the same editor for manual groups.

1. **Suggest payees to merge.** Use same-budget candidates to propose members, a surviving name and editable matching rules. Explain the shared evidence. Preview with the same deterministic matcher used by manual groups. Keep independent records until confirmation.
2. **Categorize the combined payee.** For each proposed group or an explicit request on a manual draft, send full evidence for the complete proposed membership and all eligible categories to Jev. Above the provider option limit, compare bounded sets then finalists. Return one editable category suggestion for the merged payee. Show its source separately from the group suggestion. Invalidate suggestions when membership changes and allow a fresh request. Preserve explicit choices. Keep a shared default when existing answers agree. Require a choice on conflict even when Jev recommends one. On failure keep the draft editable with manual selection. Save the chosen category on confirmation and use it for future matches without further Jev calls.

## Create rules from visible data

**By payee** and **Transactions** are two ways to inspect the same merge preview. Preserve filters, selected records, draft conditions and totals when switching. Expand a payee to inspect individual payments. Show Create rule on the group and Create rule from this on a selected row or its action menu, both nested and flat. Support keyboard and touch. Allow browsing additional candidates outside current matches so an existing rule can grow.

Open one editor with the original bank text and available metadata. For a group, offer shared facts or show the distinct values for explicit selection. Never silently choose the first payment. Prefer a literal exact match and let the person choose another supported operator or metadata field. Show missing or conflicting values. Dates and amounts are context unless supported by the matcher.

**New rule** creates an independent condition in the merge draft. **Add to existing** selects a destination and adds an alternative under Match any. Keep each condition in the existing rule format. Show the combined OR preview, deduplicate repeated conditions and overlapping matches, and guard against changing another payee’s ownership. Adding to the draft makes no ledger changes. Confirm once with Merge and categorize.

Verify that adding UBER *TIP to UBER *TRIP expands three payments to six and R$ 85,00 to R$ 100,00. Test all three entry points, both destinations, cancellation, duplicate matches and switching views mid-edit. Verify one request displays the group and category together, manual groups, changed membership and a manual category override.

## Transactions and mobile

Apply the same visual language to the existing Accounts register. On desktop keep the account selector beside a searchable table with balances, filters, view controls and bulk actions. Expand the selected row to show the original description, Edit and Create rule from this. The first explicit category for a payee without a default teaches its future default, including bulk edits per payee. Later changes affect only selected payments. Use an atomic check on the server and allow learning again after clearing the default. Creating a rule opens a merge draft. Preserve selection, filters and scroll on return. Keep import, reconcile, undo, redo and existing register actions accessible.

On phones replace the sidebar with an account picker and the table with payments grouped by date. Keep amounts aligned and show category and account under each payee. Use a separate selection affordance for bulk actions. Keep secondary commands in the overflow menu.

Categorize opens a searchable group list on phones. Open one draft to review Jev’s proposed members and editable category. Switch between By payee and Transactions in place. Keep the total and merge action above the safe area. Offer Keep separate in group actions. Use a scrollable rule sheet for both new and existing rules. Closing it restores the originating row. Preserve state through rotation, keyboard display and navigation.

Test compact phones, tablets and desktop with large text, long names, English and pt-BR. Verify touch targets, screen reader labels, keyboard focus, no horizontal scrolling on phones and identical totals across views. Reference mockups in mockups/payee are ledger-desktop.png, phone-ledger.png, phone-groups.png, phone-by-payee.png, phone-list.png and phone-rule.png.

## Money direction and Pluggy grouping

Show From → To in the register, with category separate. An expense goes from the selected account to the receiver. Income comes from the payer into the account. Show a linked transfer once across all accounts, with both endpoints and no effect on income or spending. Preserve each account’s own ledger balance. Label missing information explicitly.

Keep Transactions and Grouped available in both modes on desktop and phone. Support grouping by resolved payee, source, destination and Pluggy counterparty. Use shared/src/domain/counterparty.ts with paymentData.payer on inflows and paymentData.receiver on outflows. Offer explicit grouping by available metadata such as document or bank account. Mask sensitive values for display. Never match on visible suffixes alone. Keep weak or missing identities separate from confirmed matches. Keep incoming and outgoing payments in separate groups even for the same counterparty. Separate currencies.

Persist derived grouping keys during ingestion and backfill in Temporal. Expand a group to inspect the contributing accounts, original descriptions and matching evidence. Offer the same rule editor from a group or payment. Grouping alone never changes payees. Verify two payments from Itaú and Nubank to the same Uber receiver sum to R$ 37,00 and the R$ 250,00 internal transfer counts once. Check both modes retain the same filters and selection.

## Weighted rules and category exceptions

Give each rule an editable weight. Highest weight wins across all rule types. Give existing rules equal weight. For ties reuse the current matcher (metadata, exact, prefix or suffix, contains, then longest condition and oldest rule within a tier). Jev may propose weights on new rules for review. Example: Uber Eats at 100 before general Uber at 10. Use the same evaluation order in preview, manual edits, Jev drafts, imports and Temporal replay. Show a collapsible Evaluation order panel in Payees on desktop and mobile. Show observed competing rules first, including their owners, destinations, weights and conditions. Offer a searchable view of all budget rules. Allow editing in place. Show the winning rule and skipped alternatives for a sample transaction. Preview consequences before saving.

Identified refunds inherit the spending category. Other incoming payments remain independent, even for the same payee. Keep incoming and outgoing groups separate. Test refund versus earnings, clearing and relearning with a bulk edit, partial creation of Uber Eats, conflicting defaults and zero Jev calls until explicitly requested.

## Automatic updates after a weight edit

Apply the new order to future imports and automatically re-evaluate eligible uncategorized payments in Temporal. Use the winning payee’s applicable default when available. Skip categorized payments entirely, including their payee links. Check eligibility and rule revision again at write time so an edit during processing wins. Use Transactions bulk edit for individual corrections or explicitly include categorized matches in a group preview. Test a higher-weight text rule beating metadata, unchanged equal-weight behavior, and a payment categorized between preview and execution.

## Global acceptance test

Seed two accounts with six eligible matching payments across different dates, one already categorized match, one unrelated payment and a matching payment in another budget. With the toggle off, open a rule from one filtered row. The full preview must show the same six payments and total in both views on desktop and mobile. Confirm once. Exactly six become categorized and leave the queue. The unrelated payment stays visible. The completed payment and other budget stay unchanged. Repeat with a stale preview, an interrupted Temporal activity and a concurrent manual edit. Verify no overwrite or duplicate work.

Desktop references in mockups/payee include rules-by-payee.png, rules-transactions.png, rule-from-payment.png, flow-list.png and flow-groups.png. Their mobile counterparts are phone-groups.png, phone-by-payee.png, phone-list.png, phone-rule.png, flow-phone-list.png and flow-phone.png.

## Include already categorized transactions

Place this switch above the merge preview on desktop and mobile, shared by By payee and Transactions. Start off for each new draft. Keep the setting when switching preview views. Never carry it into other drafts, ordinary weight edits, sync or automatic processing.

Off includes only eligible uncategorized matches. On also includes eligible categorized payments across the budget where the proposed group wins under the weighted rules. Show how many will be newly categorized, how many will change and which existing categories will be replaced, including manual choices. Show the old and proposed payee and category for each affected row. Keep protected transfers and splits excluded. Changing the switch refreshes the preview without writing data or calling Jev.

Only Merge and categorize applies the change. Default the shared request flag to false. Bind it to the preview revision and carry the confirmed scope into the Temporal job. Skip and report payments edited after preview. Record previous payees and categories for undo.

Repeat the global test with the switch on. The preview now includes six uncategorized payments and one categorized match. Turning it off returns to six without writes. Confirming with it on updates all seven, leaves unrelated payments untouched and lets undo restore the original category. Verify a new draft starts off.
