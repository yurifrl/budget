# YNAB plan behaviour — parity research

Research done live in the owner's YNAB budget (Chrome Dev profile, `app.ynab.com`,
budget "Casa"), 2026-11-27, to pin down the exact plan-page semantics our engine
must match. Companion-background: epic `budget-4u4d` — "Plan numbers must match
accounts: Ready to Assign + available in categories = account balances (YNAB parity)".

Every claim below is backed by a screenshot in `docs/evidence/ynab/` and/or a
canonical YNAB help-doc URL. Amounts are in `R$` with `,` decimal separator,
exactly as the YNAB UI renders them.

Evidence index:

| File | What it shows |
|---|---|
| `evidence/ynab/00-plan-page.png` | full plan page, accounts sidebar + header |
| `evidence/ynab/01-rta-breakdown.png` | Ready to Assign breakdown modal |
| `evidence/ynab/02-plan-full.png` | full plan page (post-interaction) |
| `evidence/ynab/03-category-edit-modal.png` | category edit modal (Hide / Delete) |
| `evidence/ynab/04-delete-category-popup.png` | delete-confirm popup (reassign flow) |
| `evidence/ynab/05-uncategorized-row.png` | Uncategorized Transactions row at top of budget |

---

## 1. Hide — what it does, where hidden categories live

**Access (web):** double-click the category name → edit modal with `Hide | Delete`
(left) and `Cancel | OK` (right). See `03-category-edit-modal.png`.
Canonical: https://support.ynab.com/en_us/adding-removing-and-customizing-categories-a-guide-HJFO5j909

**What hiding does to the numbers: nothing.** Hiding only removes the category
from the visible list. Its Assigned, Activity and Available keep their values, its
money stays where it was, and **Ready to Assign does not move**. YNAB's own wording:
"Once a category has activity … we recommend hiding it instead [of deleting]. It's
much less destructive."

**Where hidden categories go:** a `Hidden Categories` (web) / `[#] hidden categories`
(mobile) header appears at the very bottom of the category list (scroll down).
Clicking it lists the hidden categories/groups; pick one to unhide (web: click the
header then choose from the list that pops up; mobile: `Unhide [#] Categories`).

Help-doc "How to Hide and Unhide" (web) verbatim:
- Hide → `Plan` → double-click the category or group name → choose `Hide`.
- Unhide → `Plan` → scroll to bottom → click the `Hidden Categories` header → choose the item to unhide.

---

## 2. Delete — the move-money popup and its rules

**Access (web):** double-click the category name (not the checkbox) → `Delete`.

**Popup (with activity) — verbatim from the live app**, `04-delete-category-popup.png`:

> **Delete Category**
> Before you can delete the category 1Password, you'll need to reassign your past activity to a new category.
> **Select category** [dropdown]
> Here's what will be reassigned to the new category:
> - All transactions [2]
> - All assigned amounts
> - Any remaining available amount
> [Cancel] [Delete]

So the popup reassigns three things to the chosen target category: **all
transactions**, **all assigned amounts**, and **any remaining available amount**.
There is no option to leave them floating.

**Rules (help-doc, "How to Delete Categories" + "Hiding Categories and Category Groups"):**
- Deleting a category **with no transactional history** moves its Available amount to **Ready to Assign**.
- "It's not possible to leave transactions uncategorized. They must be reassigned to a new category."
- "Deleting a category with past credit card activity will affect the Credit Card Payment category."
- Credit card **payment** categories can be hidden but **not deleted**; Credit Card Interest can't be deleted either.

Source: same canonical URL as §1.

---

## 3. Uncategorized Transactions — the automatic row

When a cash account has uncategorized transactions, YNAB shows a special
**Uncategorized Transactions** row as the **first row of the budget, above the
Credit Card Payments group**. `05-uncategorized-row.png`.

Row columns (Nov 2026, live):
- `ASSIGNED` = `−` (a dash — it cannot be assigned to)
- `ACTIVITY` = `−R$4.000,00` (sum of this month's uncategorized **cash** spending, negative)
- `AVAILABLE` = `−R$4.000,00` (negative = cash overspending)

Selecting the row opens its "Available Balance" detail (`02-plan-full.png`):
`Cash Left Over From Last Month − · Assigned This Month − · Cash Spending −R$4.000,00`.

The warning shown alongside it is explicit about the rule:
> "Uncategorized cash transactions still affect your plan! Assign them to categories or R$4.000,00 will be deducted from the amount you have available to assign next month."

**Rule:** uncategorized **cash** spending creates negative Available on this row
(cash overspending) and is **deducted from next month's Ready to Assign**.
Uncategorized **card** spending does **not** appear here — it rides on the card
account and shows in that card's payment category as **credit overspending / debt**
(see §4). Clicking the row name opens the category detail panel; it does not
navigate to the register.

---

## 4. The identity — RTA, Available, account balances

YNAB computes Ready to Assign from a fixed breakdown. Live, November 2026
(`01-rta-breakdown.png`):

| Component (money in) | Amount |
|---|---|
| Ready to Assign left over from October | −R$388,69 |
| Inflow from Debt Account | +R$10,00 |
| **subtotal (in)** | **−R$378,69** |

| Component (money out) | Amount |
|---|---|
| Cash overspending in October | −R$5.000,00 |
| Assigned in November | −R$100,00 |
| **subtotal (out)** | **−R$5.100,00** |

> **Total Ready to Assign = −R$378,69 − R$5.100,00 = −R$5.478,69**

Verified arithmetic: `(−388,69) + 10,00 − 5.000,00 − 100,00 = −5.478,69`. ✓

**The equation (per month):**

```
RTA(m) = RTA_leftover(m−1) + inflow(m) − cashOverspend(m−1) − assigned(m) − assigned(m, future months)
```

Key consequence confirmed by the breakdown: **cash overspending** from a prior
month is subtracted from this month's RTA; **credit overspending is not** — it
lives as debt in the card's payment category (its Available goes red, not into RTA).

**The zero-sum identity YNAB maintains** (the invariant our `budget-engine-spec.md`
I1 encodes):

```
Σ cash account balances = RTA + Σ spending-category Available + Σ credit-card-payment Available
```

with negative Available kept as-is (so an overspent category contributes a
negative, and `creditOverspend` is the part that cancels the card spend). Per
card: `underfunded = max(0, debt − max(0, paymentAvailable))` (`I2`).

In this budget: cash accounts total `R$18.566,94`; credit accounts total
`−R$4.562,69` (Itau Cartão `−R$4.552,69`, Teste `−R$10,00`). The card "Teste"
payment category shows `R$0,00 / −R$10,00 / −R$10,00` — a live example of
**uncategorized (or over-) card spending** landing as a negative Available in the
payment category (debt), never in RTA.

---

## 5. Gaps versus our plan page

Observed on `budget.syscd.live/plan` (budget "Casa", Nov 2026) against the owner's
stated real balances (epic `budget-4u4d`):

1. **RTA exceeds on-hand cash.** Prod RTA `R$75.545,89` while cash accounts total
   `R$59.171,74`. In a correct zero-sum, RTA itself can never exceed total cash.
   (Owner: RTA was `R$76.070,88`; see gap 2.)
2. **Hide changes RTA.** Hiding a category moved RTA `R$76.070,88 → R$75.545,89`
   (a `R$525` drop). YNAB §1: hide must leave RTA, Available, Assigned and Activity
   untouched — it only relists the category under "Hidden Categories". → bring our
   hide in line with §1.
3. **Cash/card balances out of sync with the bank.** Prod `Itau Cartão −R$21.448,14`
   vs real `−R$21.151,16` (`R$296,98` off); `Nubank Cartão −R$2.059,02` vs real
   `−R$2.050,36` (`R$8,66` off). Owner also flags it as "linked card balances differ
   from the bank".
4. **Empresa balance unconfirmed.** Prod `+R$53.537,26` vs owner's `R$45.537,26`
   (`R$8.000,00` diff, owner marked "unconfirmed").
5. **Payment-category numbers look wrong.** Prod `Credit Card Payments` group shows
   `Itau Cartão` Assigned `−R$97.235,07`, Available `R$0,00`, and `Mes` group
   Assigned `−R$91.653,79`. These large negative assignments have no analogue in
   YNAB's model (§4): a payment category's Assigned should reflect money budgeted
   toward the card, bounded by the debt/`underfunded` relationship (`I2`), not a
   five-digit negative.

Our `docs/budget-engine-spec.md` invariants **I1/I2 and the R4/R5/S4 rules already
match YNAB** (they are tagged `[YNAB]`). The gaps above are implementation/sync
defects, not spec drift: the equation is right, the numbers on the page are not.
