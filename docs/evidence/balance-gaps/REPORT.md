# Casa account balances vs the bank — the three gaps, to the cent (budget-pzrk)

2026-11-27. Budget `Casa` (`b35979ff-cce2-4226-9d70-bfc8b45bf1ec`).

Method: production was read **only** through the deployed API with read operations
(`connections upstream list`, `budget transactions list|get`), never written. The local
`budgetnew_dev` copy of that budget is byte-for-byte production (4 401 rows, per-account
sums and stored balances identical), so the documentary evidence here and the local
verification of the fix use the same data.

## Summary

| Account | App total | Real | Gap | What the gap is | Code bug? |
|---|---|---|---|---|---|
| Itau Cartão | −21.448,14 | −21.151,16 | 296,98 | one **PENDING** (not yet settled) single purchase inside the app's working balance | no |
| Nubank Cartão | −2.059,02 | −2.050,36 | 8,66 | one **PENDING** single purchase, same | no |
| Empresa | 53.537,26 | 45.537,26 | 8.000,00 | two real outflows dated 2026-11-26 are not in the app: the Contabilizei statement was last imported before them (7.000,00 + 1.000,00) | not for this gap — but a **dedupe bug had duplicated one −800,00 row** of the October statement; fixed below, removed by correction 1 |

## 1 + 2. The two cards: an unsettled authorization each

Stricter than "pending rows", the identity holds to the cent per account:

- **Itau Cartão**: cleared −20.588,88 + the pending installment −562,28
  (`EBN*TIKTOK SHSAO P01/02`, `bd88e3fa-deca-4b6f-a39a-fa8c7c5784e0`,
  `pluggy:88ed7a96-…`) = **−21.151,16 — exactly the owner's number.** So the bank counts
  the pending installment, and the only row left over is the pending single purchase
  `VERISURE BRA*MensagemSAO PAULOBRA` −296,98
  (`9e1c86ce-83b8-4dc9-8665-25ac7bd7c76c`, `pluggy:2cdc61a3-…`).
- **Nubank Cartão**: cleared −2.950,36 + the pending card payment +900,00
  (`3feca67b-c48e-45e0-8bb8-8d8e1f0578da`, `pluggy:4971f35d-…`, `PAGAMENTO_FATURA`) =
  **−2.050,36 — exactly the owner's number.** The only row left over is the pending single
  purchase `Panificadora Jolie` −8,66 (`7f3d681f-b269-40e7-8bd0-793938e8b341`,
  `pluggy:5b5c5862-…`).

The provider's own payloads for the four rows are all `status: PENDING` (raw objects via
`budget transactions get`), so `uncleared` in the app is correct, and the bank's own
figures the provider exposes do not equal the owner's reading either (`credit.used` =
43.513,29 and `latestBill.total` = 17.123,34 for Itau), i.e. the owner's figure is the
bank app's "fatura atual" (settled + installments already posted, minus lone
authorizations) which the provider API does not expose as a field.

**Conclusion: not an app defect.** The app is counting one authorization each that the bank
has not settled yet — the working balance (YNAB semantics, `docs/budget-engine-spec.md` §4
L1: the balance is the sum of non-upcoming rows) is deliberately *ahead* of the bank for
money already spent. Both differences disappear at the settlement (the sync updates the
row in place: same `pluggy:` id, `cleared` follows `POSTED`/`BALANCED`), or the row is
tombstoned if the authorization is dropped within the sync window.

## 3. Empresa: 8.000,00 = 7.000,00 + 1.000,00 that the statement has not delivered yet

Empresa is manual, fed by the Contabilizei CSV import. Its newest bank-shaped row is
**2026-11-25** (+50.000,00 NSX); everything after that day is missing. The two missing
outflows are provable from the *other* side, in the pluggy-synced accounts, both unlinked
because the Empresa leg does not exist:

| Date | Empresa outflow | Counterpart row (the bank's own data) |
|---|---|---|
| 2026-11-26 | −7.000,00 PIX to Itau Conta Corrente | Itau CC `34767ba5-2beb-448c-ac53-b27f4ad94ddd` +7.000,00, `Pix recebido YURI FREIRE LIMA LTDA`, `pluggy:ff76e550-d71a-4634-9630-05c95209a280` |
| 2026-11-26 | −1.000,00 PIX to Nubank Conta Corrente | Nubank CC `b808812f-d21d-4cc6-91d8-c37eba676b78` +1.000,00, `Transferência Recebida\|YURI FREIRE LIMA LTDA`, `pluggy:040ee4f4-3395-479a-94a0-6ca6b6922b0a` |

53.537,26 − 8.000,00 = **45.537,26** — the owner's number, exactly. There is no other
8.000,00-ish row in the whole budget after 2026-11-20 (checked across all five accounts).

So the account is *behind*, not wrong. The reconcile of 2026-11-26T12:20:36Z (09:20 local)
landed Empresa on 53.537,26; the last two an import created are the 11-25 rows
(2026-11-26T11:20:40Z = 08:20 local). The reconcile typed 53.537,26 *and* the app holds
53.537,26, so the figure typed was the bank's balance at 09:20 — which already excluded
these two PIX. They therefore left the account after 12:20:36Z on 2026-11-26, i.e. after
the reconcile and after the statement that produced the last rows. Importing the current
Contabilizei export is what closes this gap; nothing needs reconciling.

## The code bug found on the way (fixed)

While tracing Empresa, the local copy contained a genuine **duplicate on 2026-10-25**: two
−800,00 rows for the single `PIX | Yuri freire lima` line of the October statement —
`da19deab-ce47-4fe8-91a3-d2782fa80f35` (created 2026-11-24T23:04:46Z) and
`4ba6c8fa-27e5-412f-9e68-dfb0b6ade71e` (created 2026-11-26T11:20:40Z). Only one 800,00
leaves the bank, and the Nubank CC receipt it pays (`02af454c-…`) is linked to the first.

Cause — `POST /transactions/bulk` (statement import) recognised an already-stored row by
the **payee field** it had been imported under, compared exactly. The client resolves a
statement text case-insensitively (`client/src/features/import/parsers/assoc.ts`), so the
same text can resolve to a different payee between two imports: on 11-24 the row was
stored under a payee created from the text (`Yuri freire lima`), on 11-26 the review
screen associated the same text with the existing `YURI FREIRE LIMA`. Different payee →
different import key → the stored row no longer matched → new occurrence → second row.
Both uploads were correct; the server's identity for a stored row was not.

Fix (`api/src/budget/routes/transactions.ts`, `api/src/budget/store/transactions.ts`): a
stored statement row is recognised by the texts it was imported with — the payee field
**and** the statement text as the file wrote it (`import_payee_name`,
`import_payee_name_original`), trimmed, case as written — under **any** payee key. The
"no text on record" fallback and the occurrence numbering (main's `existing <=
occurrence`) are unchanged, and every earlier behaviour pinned by
`connections/rename-rules-legacy.test.ts` still holds.

- New test: `api/src/budget/routes/transactions.test.ts` → "a re-import that resolves one
  statement text to a differently-cased payee is a duplicate" (both orders). Red before the
  fix, green after.
- `docs/decisions.md`: new entry recording the identity change.
- Blast radius, measured: scanning all five accounts for the signature (same date and
  amount, YNAB import ids, texts equal ignoring case) finds this one pair and nothing else
  once it is removed — the bug produced exactly one duplicate in production.

## Data corrections for production (for the owner to approve — not applied)

Applied and verified **on the local copy only**. Against production these are the exact
changes:

1. **Remove the duplicate Empresa row.** Soft-delete
   `4ba6c8fa-27e5-412f-9e68-dfb0b6ade71e` (2026-10-25, −800,00,
   `YNAB:-800000:2026-10-25:8f865e72-3a2f-4565-a68f-975adbfe0cdc:1`,
   payee `YURI FREIRE LIMA`, unlinked). Keep `da19deab-…` (the one linked to the Nubank
   receipt).
2. **Keep the reconciled balance where it is.** To make change 1 neutral, lower the Empresa
   `Reconciliation Adjustment` `3959b63c-7288-490c-918f-a819e3d251bf` from
   78.964.350 to **78.164.350** milliunits (+78.964,35 → +78.164,35). Balance stays
   53.537,26; live rows 32 → 31. (Verified locally: sum unchanged, stored
   `cleared_balance` unchanged after the balance re-derivation.)
3. **Import the current Contabilizei export** (after deploying this build, so a re-import of
   an old month cannot duplicate). It must add the two rows of gap 3; the transfer matcher
   then links them to the two receipts
   (`34767ba5-…`, `b808812f-…`). Expected Empresa balance afterwards: **45.537,26**.
   If hand-entering instead: two Empresa rows dated 2026-11-26,
   outflow 7.000,00 with payee `Transfer : Itau Conta Corrente` and
   outflow 1.000,00 with payee `Transfer : Nubank Conta Corrente`, memo `PIX`.
4. **Cards: nothing to correct.**

## Remaining, minor (no balance effect)

- Empresa has two −100,00 rows on `2026-11-24` (occurrences 1 and 2 of
  `YNAB:-100000:2026-11-24:8f865e72-…`), while Nubank CC received 100,00 on 11-24 *and*
  100,00 on 11-25 (`0a9b4a56-…` `pluggy:199d7faf-…`, `bc36f157-…` `pluggy:094daae5-…`).
  Both rows came from the **same** upload (`created_at` 2026-11-26T11:20:40.444Z, identical
  bank text, so not the case-variant duplicate above: the file itself carried two lines).
  Either the company made two 100,00 PIX on 11-24, or one of them is the 11-25 payment
  dated a day early. Only the November export settles it. Cosmetic: links never move
  balances, and the reconcile already absorbed the amount.
- The Empresa reconcile's *typed* figure is not recorded anywhere (only the resulting
  adjustment), so it cannot be re-verified directly; its arithmetic
  (`adjustment = typed − ledger sum`) is consistent with 53.537,26.
- `POST /transactions/bulk` still counts a row whose generated `import_id` collides with an
  existing row (same amount, date, payee key, unmatched text) as a duplicate instead of
  taking the next occurrence. Not reachable with a real statement (a second row of the same
  amount on the same day under the same payee gets an earlier occurrence number), left as
  is.
