# Plan: by-account filter and account headers (budget-lul6)

Read from the running app: this worktree's API (`:3102`) against a clone of the
local Casa copy (`createdb budgetnew_test_lul6` + `pg_dump | psql`, the template
route was refused because the source DB had a live session), Expo web on
`:8094`, headless Chrome at `localhost` only.

On the clone, one group and two categories were labelled with **Itau Conta
Corrente** through the UI/API (group `Recorrentes`, categories `Mercado` and
`Ifood` own labels), and money was assigned so the figures are not vacuous:

| | November 2026 | December 2026 |
|---|---|---|
| Assigned to the account's categories | R$ 165,50 | R$ 325,25 |
| Balance (month end, Itau Conta Corrente) | R$ 5.533,92 | R$ 5.533,92 |
| In categories (Available of the filed categories) | −R$ 1.477,26 | R$ 555,25 |
| Ready to assign (this account) | R$ 7.011,18 | R$ 4.978,67 |
| Budget-wide Ready to Assign | R$ 132.411,03 | R$ 58.616,49 |
| Difference printed under the header | −R$ 125.399,85 | −R$ 53.637,82 |

`Ready = Balance − In categories` to the cent in both months
(`5.533,92 − (−1.477,26) = 7.011,18`; `5.533,92 − 555,25 = 4.978,67`), and In
categories is the sum of the Available cells the page draws (Mes 325,25 +
Recorrentes 230,00 = 555,25 in December).

Card chip (Itau Cartão, December): Debt R$ 21.448,14 · Set aside for payment
R$ 0,00 · Still to fund R$ 21.448,14 — no Ready to Assign, as specified.

## Screenshots

1440×900:

- `1440/01-plan-all-accounts-nov-2026.png` — the account chip row, "All
  accounts" selected: the page is exactly what it was before this task.
- `1440/02-itau-conta-corrente-nov-2026.png` — November, Itau Conta Corrente:
  the three figures, the honesty line, the caption, and the rows filed under it.
- `1440/03-itau-conta-corrente-dec-2026.png` — same for December.
- `1440/04-itau-card-dec-2026.png` — the card header (Debt / Set aside / Still to
  fund).
- `1440/05-no-account-dec-2026.png` — the "No account" header: In categories
  only, no balance and no Ready to Assign.
- `1440/06-category-menu-own-account-label.png` — a category's row menu with the
  person section and the new account section (its own label ticked).
- `1440/07-group-menu-account-for-the-group.png` — a group's menu:
  "ASSIGN GROUP TO…" and "ACCOUNT FOR THE GROUP…" with the group's label ticked.
- `1440/08-category-menu-inherited-account-label.png` — a category with no own
  label: the account section reads "Inherit Itau Conta Corrente" (its group's
  label), ticked.

390×844:

- `390/09-phone-account-header.png` — the phone header with the same figures.
- `390/10-phone-chips-and-rows.png` — the phone chip row and the filtered rows.

## Rows carry the label

A group header tags its own label; a category row tags its own label solid and a
label inherited from its group outlined, so the two never look the same
(`styles.accountTag` / `accountTagInherited`). The tag is hidden whenever it
would only repeat what the page already says: an unlabelled row, or a plan
already filtered to that account.

## Checks run

- `client`: `bunx tsc --noEmit`, `bunx eslint .`, `bun test` — full suite.
- `shared`: `bunx tsc --noEmit`, `bunx eslint .`, `bun test`.
- The engine (`domain/zeroSum.ts`) was not touched: the per-account figure is
  derived from the one engine month.
