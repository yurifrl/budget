# Repair a budget's card-payment setup (budget-tcqa)

The plan engine links a card to its payment envelope through the budget's
card-payment group: it only looks for a payment category inside a group flagged
`is_credit_card_payments` (`client/src/domain/payments.ts`, `resolveCardLinks`).
Account creation writes that group; a restored or imported budget brings its own
groups unflagged, so on such a budget no card is linked, card spending funds no
envelope, and the card debt stays outside the plan (the symptom: RTA looks above
the cash on hand).

Two things the repair does, per budget:

1. **Flags the group the budget already has.** When there is no flagged group and
   exactly one unflagged live group whose live categories all carry the name of an
   open card, that group is adopted (both `is_credit_card_payments` and `internal`,
   as account creation writes it). More than one such group, or none, is left alone
   — adopting the wrong group would rewrite a plan.
2. **Gives every open card the payment category it is missing.** Nothing else: no
   money is assigned, no transaction is touched, no category is renamed or deleted.

Rules: `docs/decisions.md` ("Card payment categories"). Code:
`api/src/budget/domain/card-payments.ts`.

Nothing runs on its own: it is a script, run per budget, by a person. A restore
already runs the same function, so only budgets that were imported before this
fix need it.

## 1. Report (read only)

```
DATABASE_URL=postgres://... bun api/scripts/repair-card-payments.ts --budget <budget-uuid>
```

Runs inside a READ ONLY transaction and prints JSON:

- `cards` — the open, on-budget CREDIT accounts the rules considered.
- `flagged_group` — the group that already carried the flag (then nothing is
  adopted).
- `adopted_group`, `candidates`, `reason` — which unflagged group would be
  adopted; `candidates` lists every group whose categories are all card names, and
  `reason` says why none was adopted (`no_candidate`, `ambiguous`, or
  `already_flagged`). Read this before `--apply`: `ambiguous` means two plausible
  groups and the script will not pick one.
- `creates_group` — the standard "Credit Card Payments" group would be created
  (there is no group left to hold the categories).
- `categories_missing` — cards (type `creditCard`) with no payment category in
  that group; each gets one when applying.

## 2. Apply

Take a backup first, then:

```
DATABASE_URL=postgres://... bun api/scripts/repair-card-payments.ts --budget <budget-uuid> --apply
```

One transaction. It prints the plan it executed. Run it again: `categories_missing`
is empty and nothing is written.

## 3. Verify

Report again (nothing to do), and:

```sql
-- the group the plan reads as the card-payment group (expect one row)
SELECT id, name FROM category_groups
 WHERE budget_id = '<budget-uuid>' AND is_credit_card_payments AND NOT deleted;

-- every open card has a live payment category named after it (expect 0 rows)
SELECT a.name
  FROM accounts a
 WHERE a.budget_id = '<budget-uuid>' AND NOT a.deleted AND NOT a.closed
   AND a.on_budget AND a.account_group = 'CREDIT' AND a.type = 'creditCard'
   AND NOT EXISTS (
     SELECT 1 FROM categories c JOIN category_groups g ON g.id = c.group_id
      WHERE c.budget_id = a.budget_id AND NOT c.deleted AND g.is_credit_card_payments
        AND lower(c.name) = lower(a.name));
```

Then open the plan for the card's month: the payment envelope carries the card's
activity and the card debt inside it, and Ready to Assign is the cash-backed
amount.

Balances do not change: the repair moves no amount and writes no transaction. The
envelopes do change, because the engine now links what it could not see before.
