---
title: "Transfers: pair own-account legs by bank ids, learn counterparties on the payee"
date: 2026-12-04
description: Make a transfer exist only when an OUT in one owned account is paired with the IN of another. Drop the Pluggy-label-only "looks like a transfer" flag, auto-pair on amount + date + bank counterparty ids (100% precision / 95.6% recall on Casa history), let the person link by hand from the Transfers area, and remember the other side's bank identity on the payee so the next row pairs by itself. Jev and manual accounts follow the same rules.
tags: [transfers, matcher, payees, pluggy, jev, budget-fpay, budget-ee41, budget-ld3d, budget-jp4e, budget-riaq]
---

# Transfers: pair own-account legs by bank ids

Evidence: `docs/evidence/2026-12-04-transfer-pairing-analysis.md` (budget-riaq, done; attached as
`ev-14fb70`). Read it first; the numbers below come from it. Personal ids stay masked in code,
tests, fixtures and commit text (`<holder_cpf>`, `<company_cnpj>`, `…946-6`).

## What the person sees (plain words)

- A row is a transfer only when the money that left one of your accounts is the money that
  arrived in another of your accounts, and the two rows are joined. A row with no other side is
  an ordinary entry that needs a category. The "looks like a transfer" mark that came only from
  the bank's own label ("Same person transfer", "Credit card payment") is gone.
- The app joins the two rows by itself when it is sure: same amount, at most 3 days apart, the
  best match for both rows, and the bank's own account details on at least one row point at your
  other account (and nothing points somewhere else). Card bill payments join when the checking
  row says "Pagamento de fatura" and the card row is the card's "Pagamento recebido".
- When it is not sure (no bank details, or several equal choices), the pair is offered on the
  **Transfers** page, where you confirm it, pick the right other row, or link to another account
  by hand. Categorize no longer asks these questions.
- When you join two rows, the app remembers how the bank describes the other side (bank, branch,
  account number, or a company's CNPJ) on the account it went to, like YNAB: in Payees, on that
  account's "Transfer : Itaú CC" payee, next to its renaming rules ("Bank accounts: 341 / 9395 /
  …946-6"). You can move an entry to another account or remove it. From then on, rows with those
  details join by themselves, whatever text the bank put on them. Your own CPF alone never joins
  anything: you have accounts outside this budget with the same CPF.
- The app starts with nothing learned. Card bill payments join by themselves from day one; any
  other transfer joins by itself only after you link the first one by hand (per bank details,
  so per account and bank).
  Until then those pairs wait for you on the Transfers page.
- In a manual account, choosing another account as the payee makes a transfer and creates the
  other row; editing or deleting one side changes or removes the other.
- The 4 old wrong links from the YNAB import are not touched. A report lists them; fixing them
  waits for your decision.

## Definition of done (all must pass)

1. `task typecheck`, `task lint`, `task test` green (api with `BUDGET_REQUIRE_TEST_DB=1`).
2. `bun api/scripts/transfer-pairing-eval.ts --budget <casa>` (read-only) against local
   `budgetnew_dev` prints two runs. **Zero stored identities** (the expected production
   behaviour at launch; decided 2026-12-04: start empty): auto links contradicting the truth = 0,
   lone rows flagged as transfers = 0, auto-link count reported next to today's matcher on the
   same data (expected: card bill payments, about 271, nothing id-based). **Identities learned in
   memory from existing links** (local eval only, never written; shows the ceiling once the
   person has linked once per identity): auto links ≥ 329, contradicting = 0, account-level
   recall ≥ 95%. Both numbers go on the tk task.
3. No code path reads Pluggy `category` as positive transfer evidence, and a transfer-like
   category ("Same person transfer", "Transfer - PIX", "Credit card payment") is neutral, never
   `against` (matcher test pins both).
4. A test in `api/src/categorize/candidate-rule.test.ts` asserts that, for a seeded budget, the
   rows Categorize treats as having a transfer counterpart (and the accounts offered) equal
   `transferOverview(...).counterparts` from the matcher, including a card-purchase and a
   5-days-apart case where both say "none".
5. The Transfers page and the payee "Bank accounts" card render in web (screenshot evidence on
   the tk tasks), en + pt-BR strings in place.
6. Nothing ran against production; the audit/repair script was only run read-only. There is no backfill script.

## Phase map

| Phase | Task | Content |
|---|---|---|
| 0 | budget-riaq | analysis (done) |
| 1 | budget-fpay | counterparty extraction + normalisation |
| 2 | budget-fpay | counterparty identities bound to an account, shown on its transfer payee (migration, store, contracts) |
| 3 | budget-fpay + budget-ee41 | matcher: id support / contradiction, mutual-best, bill signature; label-only flag removed |
| 4 | budget-fpay | learn on person-made links; read-only audit/repair script |
| 5 | budget-fpay | client: Transfers page, payee "Bank accounts" card |
| 6 | budget-jp4e | Jev counterpart check uses the matcher's candidates |
| 7 | budget-ld3d | manual-account transfer tests (add / edit / delete) |

Phases 1 → 2 → 3+4 are sequential. **Phases 3 and 4 ship in one release**: `linkTransfers`
runs after every sync (`transfer-links.ts` module doc), so the stricter matcher alone would stop
id-based auto-links until identities exist; with Phase 4 the person's first hand link per
identity restores them. There is no backfill (decided 2026-12-04: start empty).
5 starts after 2's contracts exist and ships with 3+4. 6 after 3. 7 is independent (can run
first). One `tk work` worktree per task; budget-fpay may be split with
`tk q --parent budget-fpay` per phase if the reviewer prefers smaller diffs.

---

## Phase 1: counterparty extraction and normalisation (budget-fpay)

Where the data is: `connection_transactions.raw_payload->'paymentData'`, shape (verified):
`{ payer|receiver: { name, routingNumber, branchNumber, accountNumber, routingNumberISPB,
documentNumber: { type: 'CPF'|'CNPJ', value: '00.000.000/0001-00'-style, masked } } }`. The **other side**
of a row is `receiver` on an OUT (amount < 0) and `payer` on an IN; the own side carries the
holder's document only.

Files:
- `api/src/connections/ledger-reads.ts`: extend `ImportHint` and `listImportHints` (one query,
  no new function) with `description` (`raw_payload->>'description'`), `counterparty` (the raw
  `paymentData->'payer'` / `'receiver'` object picked by the sign of `t.amount`, so the query
  joins `transactions`), and `ownDocument` (the opposite object's `documentNumber.value`). Keep
  budget's rule: budget reads these tables only through this module. (Picking by the raw
  payload's own `amount`/`type` would avoid the join, but card payments arrive as CREDIT with a
  negative amount (evidence §4) and `type` is empty on some local rows, so the stored,
  sign-normalised `t.amount` is the safe source.)
- New `api/src/budget/domain/counterparty.ts` (pure) + `counterparty.test.ts`:
  - `type Counterparty = { bank: string|null; ispb: string|null; branch: string|null;
    account: string|null; document: string|null; documentType: 'CPF'|'CNPJ'|null }`.
  - `normaliseCounterparty(raw)`: every field digits-only; `bank`, `branch`, `account` without
    leading zeros (`'0001'` → `'1'`, `'03113242-4'` → `'31132424'`); `document` digits only,
    `documentType` from `type`, else by length (11 CPF, 14 CNPJ); all-null → `null`.
  - `isDiscriminating(c)`: true when `account` is present (bank/branch/account), or `document`
    is a CNPJ. **A CPF without an account number is never discriminating, with or without a bank
    code**: the holder has another Nubank account outside the budget (260/…041-7) that Itaú
    describes exactly like Nubank CC (260 + holder CPF), plus 9+ other own accounts (evidence §2).
    Such a counterparty is never stored, never learned and never supports a pair.
  - `identityKey(c)`: the canonical stored form of a discriminating counterparty, so one
    counterparty has one row: with an account number → `bank|branch|account` (document dropped);
    otherwise (CNPJ) → `cnpj|<digits>` (bank kept as an extra column, not part of the key).
    Precedence when matching: an account-number identity beats a CNPJ identity.
  - `compatible(stored, row)`: every field present on both must be equal (bank compared by
    code, falling back to ISPB when one side lacks a code); account numbers equal when both have
    one, else CNPJs equal. A missing bank code on either side is compatible (Itaú sent none
    before 2026-06-10, so `?/cnpj` and `301/cnpj` are the same identity).
  - `billPaymentOut(hint)`: checking OUT whose description starts with "Pagamento de fatura"
    (case/accents folded), or category "Credit card payment", or `operationType` `PAGAMENTO_FATURA`.
    `cardPaymentIn(hint)`: card IN with `operationType` `PAGAMENTO_FATURA` or description
    starting "Pagamento recebido".

Success criteria:
- `cd api && bun test src/budget/domain/counterparty.test.ts` passes with cases: Nubank full id,
  CNPJ with and without bank (compatible both ways, one key), holder CPF alone and holder CPF +
  bank 260 (both not discriminating), zero-padded branch/account normalised, null `paymentData`,
  masked fixtures only.
- An existing sync test (`api/src/connections/sync-transfers.test.ts`) asserts
  `listImportHints` returns `counterparty` for a payload with `paymentData`.

## Phase 2: identities on the account, shown on its transfer payee (budget-fpay)

Decided 2026-12-04 (the person, after comparing with YNAB): **on the account**. This mirrors
YNAB, where each account has one "Transfer : <account>" payee and renaming rules on it are how
imports learn a transfer. Here an identity is bound to an **account** (`account_id` column, the
generalisation of `transfer_rule_account_id` to one binding per bank identity) and is shown on
that account's transfer payee (`payees.transfer_account_id = X`), next to its renaming rules
(which already feed the matcher via `transfer_hints` → `MatchRow.hintAccountId`; decisions
budget-mkrt, budget-p8td). Text keys and id keys sit side by side and feed one matcher input.
Keying by account, not by payee row, matters because one account can have several transfer
payees (`transferPayeeIdsOf`, transfer-payees.ts:171) and a transfer payee can be merged or
hard-deleted (`deletePayeeRow` via `absorbPayee`, :234): the identities survive both and every
transfer payee of the account shows the same list. One identity binds to one account per budget
(unique key), so two bindings for one identity cannot exist; whatever payee text the bank used
does not matter (that text really goes to 3 accounts, evidence §6.2).

Files:
- `api/db/migrations/0136_account_counterparties.sql` (additive):
  `account_counterparties(id uuid pk default gen_random_uuid(), budget_id uuid not null
  references budgets on delete cascade, account_id uuid not null references accounts on delete
  cascade, identity_key text not null, bank text, ispb text, branch text, account_number text,
  document text, document_type text check (document_type in ('CNPJ')),
  learned_from_transaction_id uuid null references transactions on delete set null, created_at
  timestamptz not null default now())`; `unique (budget_id, identity_key)` (Phase 1's
  `identityKey`, so `?/cnpj` and `301/cnpj` can never be two rows); index on `(account_id)`.
  Accounts are soft-deleted in practice (`accounts.deleted`): the store ignores identities of
  deleted or closed accounts; the cascades only cover hard deletes (budget delete, restore). Plus
  `'0136_account_counterparties.sql': 'table:public.account_counterparties'` in
  `MIGRATION_SIGNATURES` (`api/src/core/migrate.ts`).
- New `api/src/budget/store/counterparties.ts` (SQL only, `Queryable`): `listBudgetIdentities`
  (live, open accounts only), `listAccountCounterparties`, `insertCounterparty`
  (`on conflict (budget_id, identity_key) do nothing`, returns whether it inserted),
  `findCounterpartyByKey`, `deleteCounterparty(budgetId, accountId, id)`,
  `moveCounterparty(budgetId, id, toAccountId)`; every statement scoped by `budget_id`.
- Payee merge/delete need no change (identities are not on payee rows). Budget export/restore
  (`api/src/budget/store/export.ts`, `restore.ts`) include the table so a backup keeps them;
  `budget-export.test.ts` / `budget-restore.test.ts` gain a row.
- Contracts in `shared/src/contracts/budget/transfers.ts` (where the payee transfer-rule ops
  live) and `outputs.ts`:
  - `payeeCounterpartySchema` in `outputs.ts`: `id, bank, branch, account_number (last 4 only
    on the wire: `account_hint`), document_type, document_hint (masked, last 2 digits),
    created_at`. The full digits never leave the server.
  - Extend `payeeTransferRuleSchema` with `counterparties: z.array(payeeCounterpartySchema)`
    (read by `budget_payees_transfer_rule_get`, which already works for any payee): for an
    account's transfer payee, the identities of its `transfer_account_id`; `[]` for other payees.
  - `payeesCounterpartiesRemove`: `budget_payees_counterparties_remove`, DELETE
    `/payees/:id/counterparties/:counterparty_id`, output `z.null()` (204).
  - `payeesCounterpartiesMove`: `budget_payees_counterparties_move`, PUT
    `/payees/:id/counterparties/:counterparty_id`, input `account_id`, output
    `payeeCounterpartySchema`; rebinds the identity to that account (the `:id` payee must be a
    transfer payee of the identity's current account, else 404), 400 `transfer_off_budget` for an
    off-budget account, 400 `cannot_transfer_to_same_account` for the same account.
  - Contract tests next to them (`transfers.test.ts` in shared contracts).
- Handlers in `api/src/budget/routes/payees.ts` (`implement` + existing `mountOperations`),
  `transferRuleOutput` gains `counterparties`. Path ids re-scoped by `budget_id` in SQL.
- `api/src/access.test.ts`: samples for both new path-param ops (`id`, `counterparty_id` from
  another budget → 404). `api/src/catalog-outputs.test.ts`: the transfer-rule read sample now
  includes a counterparty. Error strings in `shared/src/i18n/errors/{en,pt-BR}.ts` for any new
  code.

Success criteria:
- `cd api && bun test src/budget/routes/payees.test.ts src/access.test.ts src/catalog-outputs.test.ts`
  green; new cases in `payees.test.ts`: list → move → remove round trip; two transfer payees
  of one account show the same list, also after merging or deleting one; an ordinary payee
  returns `[]`; another budget's counterparty id is 404; inserting `?/cnpj` after `301/cnpj`
  adds no row.
- Migration runs twice on a fresh `budgetnew_test_*` DB with no change the second time
  (`api/src/core/migrate.test.ts` signature check passes).
- `cd shared && bun test` green.

## Phase 3: matcher rules (budget-fpay + budget-ee41)

All in `api/src/budget/domain/transfer-matcher.ts` (pure) and its loader
`api/src/budget/domain/transfer-links.ts` (`toMatchRow`, `loadContext`). Extend, do not fork:
`planTransfers(rows, rules, today, identities = [])` gets the identities as a new optional
argument (Open/Closed; existing callers unchanged).

Changes:
1. `MatchRow` gains `counterparty: Counterparty | null`, `ownDocument: string | null`,
   `billPayment: boolean`, `cardPaymentIn: boolean` (filled in `toMatchRow` from Phase 1's
   hint via `counterparty.ts`). `BankHint` stays (category is still read for the `against` veto).
2. New pure `claimOf(row, candidateAccount, identities)`, aligned with the measured rule
   (evidence §3, `claims.sql`): `{ account: id }` when the counterparty is discriminating and
   `compatible` with an identity bound to an owned account; `elsewhere` when it points away from
   the candidate account: compatible with ANOTHER account's identity, or the holder's own
   document with a bank code that maps to a different bank than the candidate account
   (`api/src/budget/domain/bank-key.ts` gains a COMPE code → `bankKey` map, e.g. 260 → nubank,
   341 → itau; the holder's accounts at 336/348/380/… are "own account outside the budget"), or
   a full account number while the candidate account has a full-account identity it does not
   match; `third_party` when the document differs from `ownDocument` and matches no identity;
   otherwise `neutral` (no ids, the holder's CPF with no bank, or with the candidate's own bank
   code). Non-discriminating data (holder CPF + bank) may **contradict** a pair but never
   **supports** one: contradiction only removes auto-links, so it is safe.
3. `support(o, i)`: `claimOf(o).account === i.accountId` or `claimOf(i).account === o.accountId`,
   or the bill signature (`o.billPayment && i.accountKind === 'card' && i.cardPaymentIn &&
   sameBank(o, i) !== false`), or `hintAccountId` naming the other account (the person's own
   renaming rule). `contradiction(o, i)`: either claim is `elsewhere` or `third_party`, or `o.billPayment` against a card IN that is not a payment (b\*: drops
   "Crédito de atraso" / refunds), or a card-payment IN against a non-bill OUT of a synced row.
   A contradicted pair stays a candidate for suggestions but is never linked by `auto` or `rule`.
4. Resolution per bucket (keep `resolveBucket`'s steps, change what they read):
   (1) unique; (2) the old evidence step keys on `support` instead of `rank(evidence)`;
   (3) new **closest** step: the pair with the smallest date gap for both rows, no tie
   (mutual-best); (4) ordinal pairing of same-day/same-amount repeats between the same two
   accounts (existing code), in date, bank time, id order; (5) payee rule. Add `'closest'` to
   `MatchBasis` and to `transferBases` in `shared/src/contracts/budget/outputs.ts`; keep
   `'evidence'` (its description now says "bank account ids or bill payment"). The client edit
   ships in this phase so `task typecheck` stays green: `client/src/features/transfers/
   transfers.logic.ts` (the `why` builder, ~:138) gets a `closest` branch, `why.closest` and a
   reworded `why.evidence` ("the bank account details point to this one") in
   `features/transfers/i18n/{en,pt-BR}.ts`, plus `transfers.logic.test.ts`.
5. `autoLinkable`: both untouched, group not `held` (unchanged budget-dt00 rule), `support`
   and no `contradiction`, basis in unique / evidence / closest / ordinal. A `unique` pair with
   no support is now a `sure` **suggestion**, not a link (this is the amount+date-only path that
   made the "money chain" mistakes).
6. budget-ee41: `evidenceOf` (transfer-matcher.ts ~:223-231) ends with
   `if (category) return 'against'`, so simply deleting `STRONG_CATEGORY` / `WEAK_CATEGORY`
   would turn "Same person transfer", "Transfer - PIX" and "Credit card payment" into `against`
   and veto auto-links (`autoLinkable`, ~:519). Instead keep one regex `TRANSFER_LIKE_CATEGORY`
   (`/transfer|credit card payment/i`) that returns `'none'` (neutral: never positive, never a
   veto); only other categories ("Shopping") return `'against'`. `rank`/`'strong'`/`'weak'`
   disappear from the tie-break (support replaces them). Test: a pair with id support and
   category "Same person transfer" on both legs auto-links; the same pair with "Shopping" on
   one leg does not (cash→card exception unchanged). Delete the lone-row branch
   `else if (n.evidence === 'strong' && !cardOutflow(n.row))` in `planTransfers`: a row with no
   other side gets **no** suggestion. Payee-rule rows (`review` policy) keep their one-side
   suggestion: that is the person's own rule. `PAGAMENTO_FATURA` survives only inside
   `billPaymentOut` / `cardPaymentIn`.
7. `listTransferSuggestions` adds per leg `bank_ids: 'match' | 'none' | 'elsewhere'` so the UI
   can say why (extend `transferLegSchema`, optional field).
8. Update the module doc comment and `docs/decisions.md`: new section "Transfers pair by bank
   account ids (budget-fpay, 2026-12-04)" that supersedes the evidence parts of budget-mit6 in
   place (marked like budget-dt00 did).

Eval script (read-only, precedent `api/scripts/repair-card-payments.ts`):
`api/scripts/transfer-pairing-eval.ts --budget <uuid>`: in one `READ ONLY` transaction, load
every live row as if unlinked, run `planTransfers` twice: (a) with identities learned in memory
from existing links (`learnFromExistingLinks`, in-memory, local eval only), (b) with zero
identities. Compare
with existing pointers minus the 4 contradicted links (listed by id in the script output, not
hard-coded personal data), print JSON metrics for both runs and for today's matcher on the same
rows. Run (b) is what production gets at launch (start empty, decided 2026-12-04).

Does the measured 100% / 95.6% survive "holder CPF (+ bank) never supports"? From the leg
fields in evidence §1 every true pair keeps a supporting leg without it: Nubank CC → Nubank
Cartão (267) and Itaú CC → Itaú Cartão (4) by the bill signature; Itaú CC → Nubank CC (48) by
the Nubank IN leg's full Itaú account (48/48); Nubank CC → Itaú CC (5 true) by the OUT
receiver's full Itaú account; Empresa → Itaú CC (13) and Empresa → Nubank CC (3 + 4) by the
CNPJ / 301 account on the synced leg; the corrected 2026-08-16 pair by the Nubank IN's full Itaú
id. The CPF-based Nubank CC fingerprint in the analysis only ever confirmed pairs whose other
leg already had a full id, and its job as a contradiction (money chain) is kept by the
`elsewhere` / card-payment rules. Expected: precision unchanged; recall unchanged or within the
15 tie rows. The eval's run (a) confirms it; a drop below 95% blocks the phase.

Success criteria:
- `cd api && bun test src/budget/domain/transfer-matcher.test.ts` green, with new cases
  (masked data): money chain (Itaú OUT with receiver = Nubank CC id vs Nubank Cartão payment →
  not linked, linked to Nubank CC IN); card purchase vs income (no link, no suggestion as sure);
  third-party PIX vs own IN (no auto); bill payment Nubank next-day; Itaú bill payment; refund
  on card not paired with bill payment; two R$3,000 + two R$3,000 same-day ties paired in order
  when one leg has ids; same ties with no ids → `choose` suggestion only; holder-CPF-only legs
  → suggestion only; holder CPF + bank 380 leg → contradiction (own account outside the budget);
  Itaú OUT (receiver 260 + holder CPF, no account) ↔ Nubank CC IN (payer = full Itaú id) →
  auto-link via the IN leg; lone "Same person transfer" row → no suggestion; transfer-like
  category is neutral (item 6); with `identities = []` only bill-signature pairs auto-link;
  existing budget-dt00 and budget-zkts cases unchanged.
- `bun test src/budget/routes/transfers.test.ts src/connections/sync-transfers.test.ts
  src/connections/sync-card-payments.test.ts` green (update expectations that relied on
  label-only auto-links; each changed expectation is listed in the tk note).
- Eval on local `budgetnew_dev` Casa meets Definition of done item 2 (both runs); output
  attached with `tk attach budget-fpay --evidence`.
- Phase 3 is not merged without Phase 4 (same release; see Phase map).

## Phase 4: learning from hand links, audit (budget-fpay)

1. Learn on a person's link. In `linkByUser` (`api/src/budget/domain/transfer-links.ts`), after
   `linkLegs(... 'user' ...)` for a counterpart pair: for OUT x (account A) and IN y (account B),
   bind x's counterparty to B and y's counterparty to A, through a new domain function
   `learnCounterparties(client, budgetId, pairs)` in `api/src/budget/domain/counterparties.ts`
   (store calls in Phase 2's store). Skip: null or not discriminating (any CPF without an
   account number); already compatible with an identity of the same account; the identity is
   the leg's own account. Already bound to a **different** account: keep the old binding (the
   unique key allows one), store nothing, and return a warning `counterparty_conflict` naming
   that account (the person moves it in Payees if the old one was wrong). A link to an account with a created mirror learns from the
   bank row only. `auto` and `rule` links learn nothing (they had support already).
   Extend `transferLinkResultSchema` with `counterparties_learned: z.number().int()` and the
   warning union with `counterparty_conflict`.
   After learning, `linkTransfers(client, budgetId)` runs in the same transaction, so other
   rows with that identity pair at once ("matched once, matched always").
2. No backfill (decided 2026-12-04: start empty). Production learns only from links the person
   makes from now on; card bill payments need no learning. The only replay of history is
   `learnFromExistingLinks(rows)` (pure, in `counterparty.ts`), used in memory by the local
   eval script (Phase 3); it has no write path and no `--apply`.
3. Audit/repair (report only; fixing the 4 links waits for the person):
   `api/scripts/audit-transfer-links.ts --budget <uuid> [--apply]`, logic in
   `api/src/budget/domain/transfer-link-repair.ts` (extend the existing half-linked repair
   module): list linked pairs whose ids contradict them (`contradiction` from Phase 3) with the
   matcher's proposed pairing. `--apply` would unlink and relink; YNAB-imported links have no
   `transfer_links` row, so the unlink path restores the payee from `import_payee_name` via the
   existing `resolveImportedPayee` and clears pointers. The flag stays unused until the person
   decides.

Success criteria:
- `bun test src/budget/routes/transfers.test.ts`: a person links Nubank IN (payer = full Itaú
  id) to an Itaú OUT → one identity bound to Itaú CC (visible on its transfer payee); a second
  synced pair with the same id (any payee text) is auto-linked by the same request's
  `linkTransfers`; a holder-CPF leg, with or without a bank code, learns nothing; linking the
  same identity to a different account keeps the first binding, returns the warning and changes
  nothing.
- The local eval's in-memory replay (Phase 3, run (a)) learns identities only for Itaú CC
  (341/9395/…946-6) and Empresa (its CNPJ, and 301/1/…242-4), none for Nubank CC or Itaú Cartão
  (Itaú only describes them by CPF + bank), no CPF key, and reports 0 would-be conflicts on Casa.
- `bun scripts/audit-transfer-links.ts --budget <casa>` (local, read-only) reports exactly the
  4 links of analysis §1a.

## Phase 5: client, Transfers page and payee card (budget-fpay)

Transfers UI today lives in `client/src/features/transfers/` and is shown in the Accounts
register (`features/accounts/AccountsScreen.tsx`: `TransferChips` "Looks like a transfer",
`TransferReviewList`, `TransferPopover` with "Choose match"/"Other account…") and in Categorize
(`features/categorize/TransferSection.tsx`, matcher half + Jev half).

Files:
- New `client/src/features/transfers/TransfersScreen.tsx` (+ `useTransfersScreen.ts` if logic
  grows): reuses `TransferReviewList` + `TransferPopover` + `useTransfers` across all accounts;
  shows `bank_ids` as a short reason ("bank details match Itaú CC", "no bank details").
  Exported from `features/transfers/index.ts`.
- Route `client/src/app/(budget)/transfers.tsx`:
  `export { TransfersScreen as default } from '@/features/transfers';`. Navigation entries in
  `client/src/shell/rail/BudgetRail.tsx` (the route list, ~:29, next to `/categorize`) and
  `client/src/shell/rail/BudgetTabs.tsx` (phone tabs, a `Tabs.Screen name="transfers"` like
  `payees` ~:88); `rail.logic.test.ts` path list gains `/transfers`.
- `features/categorize/TransferSection.tsx` and `useCategorizeTransfers.ts`: drop the matcher
  half; keep Jev's answers (now filtered by Phase 6), with a link "Open Transfers". 
- Register chip `chips.suggested` renamed "Possible transfers" (count = pairs only, lone rows no
  longer counted) in `transfers.logic.ts` (`chipCounts`) + test.
- `TransferPopover` / `RememberRule`: after a person link, the toast says what was learned
  (`counterparties_learned`), with "Edit in Payees". The text renaming-rule checkbox stays.
- New `client/src/features/payees/CounterpartiesCard.tsx` ("Bank accounts"), rendered by
  `TransferPayeeDetail.tsx` (an account's transfer payee) next to its `RenamingCard`, as in
  YNAB: one line per identity with bank, branch, masked account / document, learned date;
  actions Move to another account (account `Combobox`) and Remove. Hidden when empty. RTK endpoints
  `removePayeeCounterparty`, `movePayeeCounterparty` in the payees area file under
  `client/src/budget/data/api/`, re-exported from `data/api.ts`, built with
  `contractRequest`, types from `z.infer<typeof payeeCounterpartySchema>`; they invalidate the
  transfer-rule and suggestions tags.
- Pure logic: `counterparties.logic.ts` (+ test) for labels/masking; `transfers.logic.test.ts`
  updated.
- i18n: keys in `features/transfers/i18n/{en,pt-BR}.ts` and `features/payees/i18n/{en,pt-BR}.ts`
  through `t()`; bank codes, CNPJ/CPF and "Pix" on the do-not-translate list per `docs/i18n.md`;
  update the `i18n-enforced/*.json` manifests.

Success criteria:
- `cd client && bunx tsc --noEmit && bunx eslint . && bun test` green
  (`src/architecture.test.ts`: no cycles; features import each other only via barrels).
- `cd admin && bunx tsc --noEmit` unaffected.
- With `task run`, web `:8091`: Transfers page lists a seeded suggestion, linking it shows the
  learned toast, the payee card shows the identity, Remove deletes it; screenshots attached to
  budget-fpay in en and pt-BR.

## Phase 6: Jev counterpart check uses the matcher (budget-jp4e)

Today Categorize decides "has a counterpart" with its own SQL (`freeCounterpart`, 7 days, no
account rules) in `api/src/categorize/store.ts` (`TRANSFER_PAIR_OPEN`, `candidateInflow`),
`api/src/categorize/run-store.ts` (`TRANSFER_WINDOW_DAYS`, `transferCounterparts`),
`api/src/categorize/transfer-store.ts` (imports `TRANSFER_WINDOW_DAYS`, ~:20 and :63) and the
accept path `api/src/categorize/decision-store.ts:292` → `freeTransferCounterpart`
(`transfer-links.ts:392-399`) → `findCounterpartInAccount`. Result: an R$40 PIX from a third party offered as a
transfer to Nubank Cartão at 94% (a card purchase can never be a transfer leg).

Files:
- `transfer-matcher.ts`: `TransferPlan` gains `candidates: Map<string, string[]>` (every row's
  fitting, non-contradicted partners, before resolution; same `fits` + `contradiction`).
- `transfer-links.ts`: `transferOverview` returns `counterparts(id) → {transaction_id,
  account_id}[]`; export via `api/src/budget/index.ts` (categorize imports the budget barrel
  only).
- `categorize/store.ts`: `TRANSFER_PAIR_OPEN(account)` and `candidateInflow` test
  `(t.id, <account>) in (select * from unnest($a::uuid[], $b::uuid[]))` built from the plan
  (same pattern as `matcherRowIds`) instead of `freeCounterpart`. Placeholder numbers in callers
  updated.
- `categorize/run-store.ts`: `transferCounterparts` reads the plan; delete
  `TRANSFER_WINDOW_DAYS`. `categorize/transfer-store.ts`: drop its `TRANSFER_WINDOW_DAYS`
  import and window parameter (the plan already applied the window).
- `categorize/decision-store.ts` (accept, ~:292): the inflow re-check asks the matcher plan for
  a counterpart in the target account (`transferOverview(...).counterparts`) instead of
  `freeTransferCounterpart`, so accept takes exactly what the Transfers read offered (409 as
  today when none).
- `budget/store/transfers.ts`: delete the `TRANSFER_PAIR_DAYS = 7` constant; every caller
  imports the existing `MAX_TRANSFER_DAYS_APART` (transfer-matcher.ts:50, 3 days); the
  `api/src/budget/index.ts` re-export follows. `freeCounterpart` stays only for
  `findCounterpartInAccount`, i.e. a person's "Other account…" link (`linkByUser`,
  transfer-links.ts:252) and `freeTransferCounterpart`.
- Impact of 7 → 3 days on "Other account…": a bank row 4-7 days from the clicked row is no
  longer picked, so the link creates a mirror instead (a duplicate next to the real row). All
  341 real pairs are ≤ 1 day apart (evidence §1), so this is rare; to avoid the duplicate, the
  popover's "Other account…" first lists that account's free rows of the same amount within 7
  days as explicit picks (`counterpart_id` link, no window rule: the person chose it), and only
  "None of these" creates the mirror. Test in `routes/transfers.test.ts`: row 5 days away is
  offered, not auto-picked; row 2 days away is auto-picked as today.

Success criteria:
- New test in `api/src/categorize/candidate-rule.test.ts` (and `decided.test.ts` for accept): an inflow of
  R$40 from a third-party CPF and a R$40 card purchase on Nubank Cartão → no transfer candidate,
  Jev's transfer answer not shown; an inflow with a real counterpart 2 days away → shown; 5 days
  away → not shown.
- The existing assertion at `decided.test.ts:321` is rewritten to the new rule.
- The equality test of Definition of done item 4 (Categorize counterparts == matcher
  counterparts on a seeded budget, including accept).
- `cd api && bun test src/categorize src/budget/routes/transfers.test.ts` green.

## Phase 7: manual accounts (budget-ld3d)

Behaviour exists (`api/src/budget/domain/transactions.ts`, `domain/transfers.ts`
`insertMirror` / `syncMirror` / `removeMirror`; client `useAddTransaction.ts` +
`client/src/domain/transfers.ts` `transferChoices`); tests cover hand-made transfers in
`api/src/budget/routes/transactions.transfers.test.ts` but not a manual account explicitly.

Files: `api/src/budget/routes/transactions.transfers.test.ts` (new describe "manual account"),
`client/src/domain/transfers.test.ts`.

Cases: an account with no connection; create a row whose payee is another owned account's
transfer payee (by `payee_id`) → two rows pointing at each other, opposite amounts, no category,
both balances; edit amount/date/account → the mirror follows; change payee to an ordinary payee
→ mirror removed; delete either side → both gone, balances back; the matcher never suggests or
re-links either leg; a later synced bank row of the same amount in the other account inside 3
days is not auto-paired with the already-linked mirror (no duplicate link). Client:
`transferChoices` for a manual account lists every other open on-budget account.

Success criteria: `cd api && bun test src/budget/routes/transactions.transfers.test.ts` and
`cd client && bun test src/domain/transfers.test.ts` green. If the synced-duplicate case shows
a real duplicate, file it with `tk q` and leave the test as `test.todo` naming that id.

---

## Decided (2026-12-04, the person)

1. Storage: on the account, like YNAB: shown on the account's "Transfer : <account>" payee next
   to its renaming rules, keyed by `account_id`, one binding per identity (Phase 2). (Briefly
   decided "on each bank-text payee", then changed the same day after comparing with YNAB.)
2. Backfill: start empty; learning only from hand links made from now on (Phase 4). Auto-pairing
   for transfers to an account starts after the first hand link with those bank details.

## Open decision

- Fixing the 4 wrong YNAB links: run `audit-transfer-links.ts --apply` or leave them. Not blocking.

## Risks

- Removing amount+date-only `unique` auto-links lowers automatic links on accounts without ids
  (manual or card rows) until identities are learned; they become `sure` suggestions instead.
  Accepted (start empty): mitigated by shipping 3+4 together and the Transfers page.
- The COMPE code → bank map in `bank-key.ts` must cover the budget's banks; an unmapped code is
  treated as neutral (never contradiction), so a missing entry only costs a missed veto.
- Pluggy payload drift (field names) silently yields `neutral`: counterparty extraction has a
  sync test on a captured payload (`api/src/connections/testdata/`), masked.
- The legacy payee `auto` rule still links on amount+date; contradiction now blocks it, but it
  is not otherwise tightened (out of scope; follow-up via `tk q` if wanted).
