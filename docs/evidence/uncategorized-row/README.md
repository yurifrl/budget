# Uncategorized Transactions row — evidence (budget-vzyx)

Captured 2026-11-27 against this branch, budget **Casa**, own database clone
`budgetnew_test_vzyx` (API on `:3101`, web on `:8093`). Every screenshot was
gated by the assertion named beside it; the run fails if any assertion fails.

| File | Shows | Assertions before the shot |
|---|---|---|
| `1-plan-row-1440.png` | Nov 2026 plan, top of the grid: the row is the first thing under `CATEGORY / ASSIGNED / ACTIVITY / AVAILABLE`, its name carries `56 transactions`, ASSIGNED is a dash, AVAILABLE is the red overspend pill | row box starts below the column header and above every `Toggle … group` header; row text starts with `Uncategorized Transactions` and carries a `NN transactions` count; a descendant of the row paints `rgb(58, 31, 27)` (the red pill) |
| `2-detail-1440.png` | the same month with the row selected: the panel with the count, Activity/Available, the cash/card breakdown and the one consequence sentence | the sentence for this month's policy — `The cash spending here is deducted from the amount you have available to assign next month.` — is visible, and a `Cash spending this month` row exists |
| `3-categorize-1440.png` | what the row's name opens | URL is `/categorize` after pressing the name link |
| `4-december-1440.png` | Dec 2026 on Casa, which has no uncategorized activity: the row is gone | no element with the row's accessible name after switching to `Dec 2026` |
| `5-plan-row-390.png` | the same plan at phone width (390×844): row with the count on the muted **second line** under the name (a category row's own hint line), red pill | same row assertions as `1`, at 390 px, plus the count's top edge below the name's (`name y=358`, `count y=376`): it is a second line, not an inline sibling |
| `6-detail-390.png` | the phone detail sheet with the breakdown and the same sentence | the sentence is visible after tapping the row |

The breakdown numbers come from the engine (`uncategorizedFacts`, fed by
`bm.uncategorized` and `bm.uncategorizedBreakdown`), so the count and the
amounts in these shots are the same figures the plan's totals use.
