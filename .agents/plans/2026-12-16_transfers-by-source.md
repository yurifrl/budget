---
title: Transfers tab by source
date: 2026-12-16
description: Replace the per-row one-side transfer list and its bulk bar with source cards (account + direction + bank text) assigned to an account in one server step, remembered for future imports, undoable in one step and findable afterwards.
tags: [transfers, categorize, api, client, budget-dldp]
---

# Transfers tab by source (budget-dldp)

## Problem

On real data every waiting transfer question is "one side": the bank says
"transfer to yourself" and no matching row exists in another account. The
Transfers tab listed each of them as a row with "Choose match" (there is no
match to choose) and a bulk bar whose Accept is disabled for one-side rows.
111 rows were really 6 to 8 questions: "these rows of this account, with this
bank text, are transfers with which account?".

## Decisions

### 1. What a source is, and where it is computed

A source is **the account the row is in, its direction (money in / out) and
the bank's text for the row**, the text compared the way an `is` renaming rule
compares it: trimmed, then `normalizeRuleText` (lower case). One pure function
in `shared/src/domain/transferSources.ts` (`transferSourceKey`) defines it.

- The text is the one renaming rules match at import (the stored provider
  description of a synced row, else the recorded sync text; a statement row's
  import text). The server resolves it with the SAME function the rule apply
  uses (`store/rename-apply.ts` `bankTextOf`, now shared by both) and sends it
  on every suggestion leg as `bank_text`. The client never guesses it from the
  payee or the import name any more (the popover used to).
- Grouping is pure client logic over the suggestion read
  (`features/categorize/transferSources.logic.ts`), calling the shared key. The
  server does not need groups: what it must guarantee is that the rule it saves
  fires for every row assigned, and it checks exactly that with `matchRule`
  (400 `transfer_rule_mismatch` otherwise). A card saves `is <text>`, which by
  construction fires for exactly the rows with that key, so "the rule that will
  be saved" and "the rows in the group" cannot disagree.
- A row without a known bank text (hand-entered, or a synced row whose text is
  unknown) is a source of its own, and no rule is offered for it.
- Only `one_side` suggestions are sources. `sure` pairs, `choose` groups,
  `refused` pairs and Jev's answers keep their own cards (they have a real row
  on the other side to accept or pick); they are not forced into this model.

### 2. "Assign this source to account X": one server operation

`budget_transfers_assign` (POST `/transfers/assign`), in ONE transaction under
the budget's import lock (the one rule applies take, so a running bank sync
and the assign never deadlock):

1. every row: live, in the budget, unlinked, uncategorized-or-not (a link
   clears it, as today), on budget, not in X; an optional `counterpart_id`
   names the row in X to pair with (the popover's picked candidate);
2. the rule, when given, must fire on every row's bank text;
3. each row is linked to X: the named counterpart, else the free matching row
   in X (`findCounterpartInAccount`, the one counterpart rule), else a mirror
   is created there. This is the per-row code `budget_transfers_link` already
   had for `account_id`, extracted (`linkRowToAccount`) and used by both;
4. the rule is added to X's transfer payee with the same checks the payee
   screen's "add rule" makes (moved from the route to
   `domain/rename-rules.ts`, `addRenameRule`): already on that payee = kept,
   on another payee = 409 `rename_rule_exists`, nothing is written;
5. an assignment record (`transfer_assignments` + `transfer_assignment_rows`,
   migration 0137) keeps what an Undo needs: which rows, their previous
   "not a transfer"/"manual" mark and import hint, the rule and whether this
   assignment created it.

It returns `{ assignment_id, linked, matched, mirrors, rule_id, rule_created }`.
The 82-row source is one request (cap 1000 rows), not chunks plus a rule call.

The register popover's "Other account…" and "Link as transfer" with "Always
treat … as a transfer" are the same operation with one row (a source of one).
The client's separate "link, then add the rule" path (`saveRule`,
`ruleExistsOutcome`, `bankTextOf`, the transactions read the popover made for
it) is deleted.

### 3. Future rows

Today: an import whose text a transfer payee's rule wins gets a transfer hint
(`transfer_hints`), never a mirror ("the other side may arrive from the other
bank"). The matcher treats a hint as strong evidence limited to that account:
it links when a row of that account is there and the auto-link conditions hold
(both rows untouched; a unique pair, or an evidence/ordinal pair with bank
evidence), otherwise the row is a one-side suggestion. So for an account no
bank feeds (Casa's "Empresa"), "once we set one it sets the others" was false:
every new row waited for a person.

Change, kept narrow so stored rows never move by themselves (rules apply going
forward, docs/decisions.md):

- the import path knows whether a **renaming rule** (the person's assignment)
  or the literal text "Transfer : X" named the account
  (`ImportedPayeePlan.transferByRule`); the bank sync and the statement import
  hand the rows they just stored with a rule hint to the link run (`fresh`);
- the matcher plans a **mirror** for such a fresh row when it is alone (no
  matching row in the account), the hinted account has **no bank connection**,
  the bank's own category does not contradict a transfer, the row carries no
  mark and is not a card purchase. The link run creates it (method `rule`);
- a hinted account **with** a bank connection keeps today's behaviour: the row
  stays a one-side suggestion (its source card pre-selects the account) and is
  linked when the account's own row arrives;
- rows already stored are never mirrored by a sync: the person assigns them
  (the source card), which is what the 82 waiting rows need.

Duplicate protection: a mirror may still meet the real row later (the person
assigned a source to a bank-fed account, or an account without a connection
gets a statement file). Every link run first **adopts** such rows: a mirror a
link created (`created_mirror`) and exactly one later imported row in the same
account (unlinked, uncategorized, unsplit, unmarked, same amount, within
`MAX_TRANSFER_DAYS_APART` days), that row being no other mirror's candidate:
the mirror is deleted (balance reversed) and the imported row is linked to the
leg in its place. The leg keeps its link record, so unlink and an assignment's
undo still restore it.

### 4. Undo, now and later

- The toast after "Assign" (and after the popover's single-row assign) offers
  Undo: `budget_transfers_assignment_undo` (POST
  `/transfers/assignment-undo`, `{ budget_id, assignment_id }`), one
  transaction: rows still linked to the assignment's account are unlinked
  (mirrors deleted, bank rows restored, balances reversed), their previous mark
  and hint come back (a row that had a hint and no mark is marked `manual`, as
  any unlink does, so the matcher only suggests it again), and the rule is
  removed when this assignment created it and that payee still holds it. An
  assignment is undone once.
- Later: the Transfers tab lists recent assignments under the source cards
  ("Assigned", for the selected account, newest first) with the same Undo
  (`budget_transfers_assignments_list`). That is where a person goes back to
  find a choice and take it back. A row linked later by the matcher because of
  the saved rule (a future import) is not part of the assignment; unlinking it
  stays the register's job.

### 5. The Transfers tab

Per account sub-tab (kept, `?with=`): source cards first: bank text, direction,
count, total, date range, "Transfer with: <account>" (pre-selected when the
rows' hint or a transfer payee's rule that wins the text names an account),
**Assign**, **Not transfers** (dismisses every row of the source, Undo clears
the marks), and an expander showing the rows, each of which can be left out
before assigning. Then the matcher's pair cards (sure / choose / refused) and
Jev's cards, as before but without checkboxes. Then "Assigned". "Choose match"
is gone from one-side rows (they have no match); it stays only where there are
candidates.

Deleted: the Transfers bulk bar and its plumbing (`useTransferBulk.ts`,
`transferSelection.logic.ts` and test, the Transfers branch of
`CategorizeSelectionBar` and `useCategorizeSelection`, the picks in
`useTransferTab`, the matcher hide-ids), the per-row one-side rows. None-tab
and bundle multi-select stay.

## Checks

- shared, client: `bunx tsc --noEmit`, `bunx eslint .`, `bun test` clean.
- api: tsc and eslint clean; matcher unit tests for fresh rule-hinted rows
  (mirror when unconnected, none when connected, stored, marked, matched or a
  card purchase); DB tests for
  assign (matched + mirror + rule, rule mismatch 400, held rule 409), undo
  (rows, marks, rule back), mirror adoption; access and catalog-output samples.
- Browser on Casa: source cards, a card expanded, a small source assigned with
  its toast, Undo (counts and rule back), phone width.
