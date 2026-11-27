# YNAB plan behaviour — parity research

Research in the owner's YNAB (Chrome Dev profile, `app.ynab.com`, budget "Casa"),
2026-11-27, to pin down the exact plan-page semantics our engine must match.
Background: epic `budget-4u4d` — "Plan numbers must match accounts: Ready to
Assign + available in categories = account balances (YNAB parity)".

Every claim is tagged with its source:

- **[live]** — observed in the running app this session; the named screenshot is
  the evidence. Experiments were run in a scratch group `ZZ Test` that has since
  been deleted; YNAB is back at the baseline recorded below.
- **[doc]** — YNAB help article (URL given).
- **[owner]** — the owner's report on epic `budget-4u4d` (not re-verified).
- **[code]** — read in this repo's `client/` source, for §5.

Amounts are `R$` with `,` decimals, exactly as YNAB renders them.

Baseline of the sandbox at the start and end of every experiment **[live]**
(`10-zztest-baseline.png`, `29-identity-top.png`):

| | Value |
|---|---|
| Ready to Assign, Nov 2026 | `−R$5.478,69` |
| Uncategorized Transactions row | `− / −R$4.000,00 / −R$4.000,00` |
| Accounts | Itau Conta Corrente `R$18.566,94`; Itau Cartão `R$4.552,69`; Teste `R$10,00` |
| Ready to Assign, Dec 2026 | `−R$9.488,69` |

## Evidence index

| File | What it shows |
|---|---|
| `00-plan-page.png` | plan page, accounts sidebar + header |
| `01-rta-breakdown.png` | Ready to Assign breakdown modal |
| `02-plan-full.png` | plan page with a category inspector open |
| `10-zztest-baseline.png` | `ZZ Test` group with `ZZ Test A` assigned R$50,00; RTA `−5.528,69` |
| `11-zztest-hidden-top.png` | after Hide: same RTA, group total `0/0/0`, `Hidden Categories` row |
| `12-hidden-categories.png` | hidden footer expanded: `ZZ Test: ZZ Test A`, `Show all hidden categories` |
| `13-delete-zzc-popup.png` | delete popup for a category **with activity** (reassign wizard) |
| `14-delete-zzc-dropdown.png` | the reassign dropdown open |
| `15-delete-assigned-popup.png` | delete popup for a category with **assigned money only** |
| `16-delete-both-before.png` | `ZZ Test D` 20/−1/19 and `ZZ Test C` 0/0/0 before reassign-delete |
| `17-delete-moved-to-target.png` | after: `ZZ Test C` holds 20/−1/19, RTA unchanged |
| `18-delete-dropdown-options.png` | reassign dropdown: spending categories only |
| `19-uncat-cash-row.png` | uncategorized cash R$1: row `−4.001,00`, Nov RTA unchanged |
| `20-uncat-next-month.png` | Dec RTA `−9.489,69` (the R$1 landed there) |
| `21-uncat-card-row.png` | uncategorized card R$1: row `−4.002,00`, payment rows unchanged |
| `22-two-hidden-categories.png` | hidden footer with two hidden categories |
| `23-delete-dropdown-excludes-hidden.png` | reassign dropdown while a hidden category existed: not offered |
| `24-our-app-category-menu.png` | our plan page: right-click menu (Hide / Delete / Cancel / OK) |
| `25-uncat-cash-nov-rta-unchanged.png` | controlled replay: Nov RTA before/after the cash row |
| `26-uncat-cash-dec-rta.png` | controlled replay: Dec RTA moved by exactly −R$1 |
| `27-our-app-top.png` | our plan page: RTA and account column |
| `28-our-app-summary.png` | our plan page: month summary (`Assigned −514.290,55`, `Available 0,00`) |
| `29-identity-top.png` | YNAB: RTA, accounts and every group total on one screen |
| `30-identity-summary.png` | YNAB: November summary (`Available R$28.608,32`) |
| `31-our-app-hidden-footer.png` | our plan page: `Hidden categories (11)` rows with `R$ 0,00 Restore` |
| `32-our-app-group-menu.png` | our plan page: group `⋯` menu — Rename / ASSIGN GROUP TO… / Delete, no Hide |

---

## 1. Hide

**How it is reached [live]** (`10`, `11`): double-click the category name → modal
`Hide | Delete` (left), `Cancel | OK` (right) → `Hide`. Same wording in the help
doc **[doc]** ("How to Hide and Unhide", web: double-click the name → `Hide`).

**Observed, step by step [live]:**

1. Created group `ZZ Test` + category `ZZ Test A`, assigned `R$50,00`.
   Group row `R$50,00 / R$0,00 / R$50,00`; RTA `−5.478,69 → −5.528,69`
   (`10-zztest-baseline.png`).
2. Clicked `Hide`.
   - **RTA unchanged: `−R$5.528,69`** (`11-zztest-hidden-top.png`).
   - The category row disappears from the group; the **group row drops to
     `R$0,00 / R$0,00 / R$0,00`** — the hidden money is excluded from the group
     total, not from the budget.
   - A `Hidden Categories` row appears at the bottom of the list carrying the
     aggregate: `R$50,00` assigned, `R$0,00` activity, `R$50,00` available.
3. Expanded the footer (`12-hidden-categories.png`): it lists
   `ZZ Test:` → `ZZ Test A` (group: category, each clickable) plus a
   `Show all hidden categories` button.
4. Moved to Dec 2026 and back: the hidden category stayed hidden, Nov RTA
   `−5.528,69` and group `0/0/0` in both visits; Dec's footer carried the
   `R$50,00` as available **[live]** (money is kept, per **[doc]**: "the money
   stays in the category").
5. Unhid it by clicking `ZZ Test A` in the footer: row back with
   `R$50,00 / R$0,00 / R$50,00`, group back to `R$50,00`, footer gone,
   **RTA still `−R$5.528,69`**.

**Rule:** hiding is purely presentational. Assigned / Activity / Available of the
category are untouched, RTA does not move in either direction, and the money is
still counted — just aggregated under `Hidden Categories` instead of its group.
Hiding a **group** is also possible (same modal on a group row) **[doc]**.

## 2. Delete

Three distinct dialogs, decided by what the category holds. All observed live.

### 2a. Nothing assigned, no activity → no dialog at all [live]

`ZZ Test B` (created, never used, no transactions): `Delete` removed it
immediately — no confirmation, no popup, no money moved, RTA unchanged.

### 2b. Money assigned, no activity → "moved to Ready to Assign" [live]

`ZZ Test A` (`R$50,00` assigned, no transactions, `15-delete-assigned-popup.png`),
verbatim:

> **Delete Category**
> There is money currently assigned to ZZ Test A. When you delete this category,
> all assigned amounts will be moved to Ready to Assign.
> [Cancel] [Delete]

Confirming it moved exactly that money: **RTA `−5.528,69 → −5.478,69` (+R$50,00)**,
account balances unchanged. This is the only delete path with no reassignment.

### 2c. Activity present → mandatory reassignment wizard [live]

`ZZ Test D` (assigned `R$20,00`, one `R$1,00` transaction, `13-delete-zzc-popup.png`),
verbatim:

> **Delete Category**
> Before you can delete the category ZZ Test D, you'll need to reassign your past
> activity to a new category.
> **Select category** [dropdown]
> Here's what will be reassigned to the new category:
> - All transactions [1]
> - All assigned amounts
> - Any remaining available amount
> [Cancel] [Delete]

- `Delete` is dead until a target is chosen — there is no "leave them floating"
  option, matching **[doc]**: "It's not possible to leave transactions
  uncategorized. They must be reassigned to a new category."
- Choosing `ZZ Test C` and confirming (`16` → `17`): the transaction **and** the
  `R$20,00` assigned moved into the target. `ZZ Test C` became
  `R$20,00 / −R$1,00 / R$19,00`; **RTA did not change** (`−R$5.498,69` before and
  after). Money is not returned to RTA when the category had activity — it
  follows the transactions into the target.
- The target dropdown (`14`, `18`, `23`) offers **live spending categories only**:
  6 group headers + 42 categories. It **excludes** the category being deleted,
  **excludes hidden categories** (a hidden `ZZ Test F` was not listed,
  `23-delete-dropdown-excludes-hidden.png`), **excludes Credit Card Payments and
  its card categories**, and **excludes Ready to Assign** — you cannot delete a
  category into RTA.
- **[doc]**: "Deleting a category with past credit card activity will affect the
  Credit Card Payment category"; card **payment** categories can be hidden but
  never deleted.

**Summary of the delete rule:** assigned money goes back to RTA *only* when there
is no activity to move; with activity, everything (transactions, assigned,
available) moves to a category the person picks, and RTA is unchanged.

## 3. Uncategorized Transactions row

**When it shows [live]:** whenever the month has uncategorized activity, the row
is the **first** row of the list, above `Credit Card Payments`. In Dec 2026 (no
uncategorized activity) the row was absent.

**What it counts [live]** (`19`, `21`), measured by adding one transaction at a
time and reading the row:

| State | Assigned | Activity | Available |
|---|---|---|---|
| baseline | `−` | `−R$4.000,00` | `−R$4.000,00` |
| + `R$1,00` uncategorized **cash** outflow | `−` | `−R$4.001,00` | `−R$4.001,00` |
| + another `R$1,00` uncategorized **card** outflow (Teste) | `−` | `−R$4.002,00` | `−R$4.002,00` |

So the row aggregates **both** cash and card uncategorized spending, it can never
be assigned to (`−`), and its Available goes negative for spending.

**What it does to money [live]**, same two experiments, RTA before/after:

- **Current month: nothing.** Nov RTA stayed `−5.478,69` (cash case,
  `25-uncat-cash-nov-rta-unchanged.png`) and `−5.498,69` (card case).
- **Next month: the exact amount is deducted.** Dec RTA `−9.488,69 → −9.489,69`
  with the cash R$1 (`20`, `26`), and `−9.509,69 → −9.510,69` with the card R$1;
  deleting each transaction restored the previous number to the cent.
- The card's **payment** category did not move at all: `Teste` stayed
  `R$0,00 / −R$10,00 / −R$10,00` with the R$1 card outflow sitting in the
  uncategorized row (`21-uncat-card-row.png`). Uncategorized card spending is
  *not* covered by the payment category — it becomes next month's deduction.
- Deleting the transactions restored the row (`−4.000,00`) and both months' RTA
  to baseline.

**Where the money lands in our engine [derived]** — spec **R5**
(`docs/budget-engine-spec.md`, budget-xxpr). The deduction is per card and only
for what closed the month owing and unfunded:
`X = min(net uncategorized card outflow of the month, max(0, debt at month end
− max(0, payment envelope available)))` — so money already set aside on the
card's payment category pays for the purchase instead of charging it twice.
`X` leaves the next month's RTA and lands on that card's payment envelope
(`PaymentMonth.fromUncategorized`, so the envelope's Activity and Available add
up and invariant I1 still holds). Cash behaves as measured above. Not measured
in the app: whether YNAB's *next-month* payment envelope for `Teste` shows the
deducted R$1 — the RTA drop proves the money left, and the identity (§4c)
requires it to be somewhere, so the envelope is the only row that can hold it.

**What clicking does [live]:** clicking the row name opens the category inspector
on the right; no navigation (URL unchanged). Inspector text:

> Available Balance `−R$4.000,00`
> Cash Left Over From Last Month `−` · Assigned This Month `−` ·
> Cash Spending `−R$4.000,00` · Credit Spending `−`
> "Uncategorized cash transactions still affect your plan! Assign them to
> categories or R$4.000,00 will be deducted from the amount you have available to
> assign next month."

That sentence is the plain-language statement of the rule measured above
**[live]**, corroborated by **[doc]** (overspending guide: uncategorized /
overspent money is deducted from the next month's Ready to Assign).

## 4. The identity — RTA, category Available, account balances

### 4a. How RTA is computed [live]

Breakdown modal (`01-rta-breakdown.png`), Nov 2026:

| Component | Amount |
|---|---|
| Ready to Assign left over from October | `−R$388,69` |
| Inflow from Debt Account | `+R$10,00` |
| Cash overspending in October | `−R$5.000,00` |
| Assigned in November | `−R$100,00` |
| **Total Ready to Assign** | **`−R$5.478,69`** |

`(−388,69) + 10,00 − 5.000,00 − 100,00 = −5.478,69` ✓

```
RTA(m) = RTA_leftover(m−1) + inflow(m) − cashOverspend(m−1) − assigned(m)
```

Cross-checked across the month boundary **[live]**: with no changes,
`RTA(Dec) = RTA(Nov) − cashOverspend(Nov) = −5.478,69 − 4.010,00 = −9.488,69`;
after assigning `R$50,00` more in Nov, `−5.528,69 − 4.010,00 = −9.538,69`, which is
what the app showed. Assigning money lowers the current month's RTA only.

### 4b. The month arithmetic [live]

YNAB's own November summary (`30-identity-summary.png`):

```
Left Over from Last Month  R$32.518,32
Assigned in November       R$100,00
Activity                   −R$4.010,00
Available                  R$28.608,32      (= 32.518,32 + 100,00 − 4.010,00)
```

i.e. `Available(m) = Available(m−1) + Assigned(m) + Activity(m)` per category and
in aggregate.

### 4c. The identity itself, to the cent [live]

Every group total read off the plan (`29-identity-top.png`) plus the uncategorized
row:

| Row | Available |
|---|---|
| Uncategorized Transactions | `−R$4.000,00` |
| Credit Card Payments | `R$90,00` |
| Mes | `R$9.965,74` |
| Recorrentes | `R$6.487,68` |
| Projetos | `R$15.821,87` |
| Outros | `R$243,03` |
| Yuri | `R$0,00` |
| **Σ Available** | **`R$28.608,32`** |

That equals YNAB's own `Available` figure in the summary above — the two
independent readings agree.

```
Σ on-budget account balances = RTA + Σ category Available (incl. the
                               Uncategorized row and the payment categories)
```

- `Σ balances = 18.566,94 (Itau Conta Corrente) + 4.552,69 (Itau Cartão)
  + 10,00 (Teste) + 0,00 (Nuconta Compartilhada) = R$23.129,63`
- `RTA + Σ Available = −5.478,69 + 28.608,32 = R$23.129,63`

**Equal to the cent.** Both card accounts currently carry *credit* (positive)
balances, so they add to the left side; a card in debt is negative and its Payment
category holds the money earmarked to pay it, which keeps the sum unchanged. This
is exactly invariant **I1** in `docs/budget-engine-spec.md`; nothing in the spec
needs changing, and the sandbox — a real budget with real history — satisfies it
exactly.

## 5. Gaps versus our plan page

Our app: `budget.syscd.live/plan`, budget "Casa", Nov 2026 (`27`, `28`), plus
`client/` source.

1. **The identity does not hold — this is the epic.** Prod `RTA R$75.545,89` with
   `Available R$0,00` sums to `R$75.545,89`, while account balances are
   `R$59.171,74 (checking) − R$23.507,16 (cards) = R$35.664,58`. **R$39.881,31 of
   RTA has no money behind it** (`27-our-app-top.png`, `28-our-app-summary.png`).
   YNAB's equal-to-the-cent behaviour is §4c.
2. **Our month summary is internally impossible.** `Assigned −R$514.290,55`,
   `Activity −R$10.186,25`, `Available R$0,00` — by §4b, Available should be
   prior-available + assigned + activity, which can only be `0` if assigned ≈
   `+10.186,25`, not `−514.290,55` (`28-our-app-summary.png`).
3. **Delete has no move-to-RTA step and no reassignment** (§2b/§2c). Our delete is
   a tombstone — `UPDATE categories SET deleted = true` **[code]**
   (`api/src/budget/store/categories.ts:162`) — and the UI only confirms when the
   category has activity this month **[code]** (`deleteNeedsConfirm`,
   `client/src/domain/planSelection.ts:31`; `deleteFromMenu`,
   `usePlanRowMenus.ts:117`). YNAB either returns the assigned money to RTA
   (assigned-only) or forces the person to choose where transactions, assigned and
   available go (activity). Ours silently drops all of it: exercising the path on a
   category with `−R$4.010,00` assigned made the category vanish and the month's
   Assigned total fall to `−510.280,55` with no dialog and no mention of the money.
   The confirm card we do have says only "This category has activity this month.
   Delete it? Its transactions keep their history." — nothing about money.
4. **A deleted category cannot be restored from the app.** Tombstoned rows are
   absent from the plan and from `Hidden categories`; no contract exposes an
   undelete (only `categoriesDelete`) **[code]**. YNAB keeps deleted categories out
   of the way too, but never silently strands a month's assigned money.
5. **~~No Uncategorized Transactions row~~ — closed (budget-vzyx).** The plan's
   first row is now the automatic `Uncategorized Transactions` row: absent when
   the month has no uncategorized transactions, otherwise it opens the list
   above every group with `— / activity / available` (§3), the transaction count
   beside its name, and the overspend pill on Available. Its name links to
   `/categorize`, where that money gets a category; pressing the rest of the row
   opens its detail (panel on desktop, sheet on a phone) with the cash/card
   split and the one consequence sentence the engine's policy earned.
   Rules: `uncategorizedFacts`, `client/src/domain/uncategorized.ts:48` (count,
   split and sweep read from `bm.uncategorizedBreakdown`,
   `client/src/domain/zeroSum.ts:51`); `uncategorizedRow` / `footerMoneyRows`,
   `client/src/domain/planSections.ts:237` and `:296`; the row and its detail are
   `client/src/features/plan/UncategorizedRow.tsx` and
   `UncategorizedInspector.tsx`, mounted as the list header in `PlanGridBody`.
6. **Hidden categories lose their numbers** (§1). Our footer is
   `Hidden categories (11)` with rows of the form `Comprar Online R$0,00 Restore`
   (`31-our-app-hidden-footer.png`) — one column (Available) plus `Restore`, no
   Assigned or Activity, no aggregate row total, and no group:category grouping.
   YNAB's footer row carries assigned/activity/available and the aggregate (§1
   step 2).
7. **Groups cannot be hidden.** Our group menu is
   `Rename / ASSIGN GROUP TO… / Shared / Yuri Freire / Gabriele / Delete` — no
   `Hide` **[live]** (`32-our-app-group-menu.png`), while YNAB hides groups and
   their categories with the same modal **[doc]**.
8. **The menu is a right-click away.** YNAB: double-click the name → modal.
   Ours: right-click (desktop) / long-press (mobile) → popover that opens straight
   into the rename form, with `Hide | Delete | Cancel | OK` next to
   `Add to bundle ▸` and `ASSIGN TO…` **[live]** (`24-our-app-category-menu.png`).
   Discoverability, not semantics — but it is the only route to Hide/Delete.
9. **Payment categories are still wrong** (§2c shape). Prod `Credit Card Payments`
   shows `Itau Cartão` Assigned `−R$97.235,07` / Available `R$0,00`, versus YNAB's
   `R$100,00 / 0,00 / R$100,00`-shaped, debt-bounded rows (`I2`).
10. **Card balances do not match the bank** **[owner]**: prod `Itau Cartão
    −R$21.448,14` vs real `−R$21.151,16` (`R$296,98` off); `Nubank Cartão
    −R$2.059,02` vs real `−R$2.050,36` (`R$8,66` off); `Empresa +R$53.537,26` vs
    reported `R$45.537,26` (owner marked unconfirmed).
11. **Hide moves RTA in prod** **[owner]**: `R$76.070,88 → R$75.545,89` after
    hiding a category. YNAB §1: hide must not touch RTA (`11-zztest-hidden-top.png`).

Items 1–2 are the bug the epic was filed for; 3–5, 6 and 9 are the plan-semantics
gaps this research pins down; 10–11 are sync/reporting defects. The engine spec
(`docs/budget-engine-spec.md`, I1/I2, R4/R5/S4) already describes YNAB correctly —
the gap is in the store/handlers and the plan surface, not the model.

## Sources

- https://support.ynab.com/en_us/adding-removing-and-customizing-categories-a-guide-HJFO5j909
- https://support.ynab.com/overspending-in-ynab-a-guide-ryWoxEyi
- https://support.ynab.com/en_us/credit-card-overspending-an-overview-HkMGpSbJs
- https://support.ynab.com/handling-credit-cards-overview-ry7cNub1s
- https://support.ynab.com/en_us/when-ready-to-assign-is-negative-an-overview-HylZA0zCc
