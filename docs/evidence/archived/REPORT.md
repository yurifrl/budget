# Archived categories — evidence

Measured 2026-11-27 on the local Casa clone (`b35979ff-cce2-4226-9d70-bfc8b45bf1ec`,
4 376 transactions, 11 archived categories, November 2026), API on :3100 from this
worktree, Expo web on :8092, driven with `agent-browser` (1440×900 and 390×844).

The clone is a shared dev database another session also edits. All figures below were
read seconds apart, through the same domain functions the two screens call
(`planTotals`, `archivedLine`, `buildPlanSections`) — never from a test fixture.

## The plan bottom is one line, no rows, no empty group headers

`1440/02-plan-bottom.png`, `390/02-plan-bottom.png` — the plan's footer reads:

```
Archived (11)   -R$ 306.854,95   -R$ 2.021,80   R$ 0,00
```

No archived category is listed on the plan page, there is no expand control, no
per-row Unarchive, and no setting that brings the list back (the Views toggle and the
Display-pane toggle were removed with the inline section). At 390 the line draws the
two columns the phone grid draws (Assigned, Available).

A group whose every category is archived leaves the plan with them, instead of keeping
an empty header over the line. Measured on the clone (`plan sections (7)`; the archived
page has 3 sections and 11 rows):

| group | own categories | on the plan |
|---|---|---|
| `Hidden Categories` | 6, all archived | no |
| `Projetos` | 3, all archived | no |
| `Gabriele`, `Recorente - Anual` | none at all | yes, empty header (its ＋ add-category row needs one) |

## Archiving one category, before → after

`Diversão` (Assigned `R$ 365,32`, Activity `-R$ 365,32`, Available `R$ 0,00`),
archived from its row menu (`1440/01-row-menu-archive.png` — the item reads **Archive**):

| | before | after |
|---|---|---|
| Ready to Assign | 131.409,02 | 131.409,02 |
| plan page Assigned | −514.290,55 | −514.290,55 |
| plan page Activity | −106.638,55 | −106.638,55 |
| plan page Available | −96.452,30 | −96.452,30 |
| archived line count | 11 | 12 |
| archived line Assigned | −306.854,95 | −306.489,63 (`+365,32`) |
| archived line Activity | −2.021,80 | −2.387,12 (`−365,32`) |
| archived line Available | 0,00 | 0,00 |

The plan page's three totals and Ready to Assign do not move: archiving moves a row,
never money. The archived line moves by exactly the archived category's figures. The
screenshots above were taken after unarchiving `Diversão` again, so they show the
"before" column.

## The shared grid

`1440/03-archived-page.png`, `390/03-archived-page.png` — `/archived` is the same grid:
month nav, person filter, column header, group headers with totals, rows with the three
columns, row menu, click-to-assign and selection. The row menu there reads **Unarchive**
(`1440/06-archived-row-menu-unarchive.png`).

Invariants checked on the same clone (every read printed `line == page rows: true`,
`group headers == their rows: yes`):

- the line's three totals equal the sum of the archived page's rows;
- each archived group header equals the sum of the rows under it;
- under a person filter both narrow to the same rows (all 11 archived categories in this
  clone are shared, so the narrowing is identity there; the owned/shared case is covered
  by `client/src/domain/planSections.test.ts`).

Unarchiving `Diversão` from the archived page returns the clone to the "before" column
above exactly (count 11, −306.854,95 / −2.021,80 / 0,00, Ready to Assign 131.409,02).

## Entry points

`1440/05-settings-menu-archived-row.png` — **Archived Categories** in the settings menu,
between Manage Payees and Linked banks, and the plan's quiet line (its link).
