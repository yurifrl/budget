---
title: Transfer pairing analysis (OUT in one owned account to IN in another)
date: 2026-12-04
description: Read-only measurement over budget "Casa" (budgetnew_dev) of how reliably own-account transfers can be paired, using amount+date and the Pluggy payer/receiver ids in raw_payload.
tags: [transfers, matcher, pluggy, evidence, budget-riaq]
---

# Transfer pairing analysis (budget-riaq)

Data: local `budgetnew_dev`, budget **Casa** (`b35979ff-…`), snapshot on 2026-12-04. All queries ran
inside `BEGIN READ ONLY` with `default_transaction_read_only = on` (temp views were refused, so
everything is CTEs). No writes. The other budgets this user belongs to are seed, demo or E2E
budgets (≤ 20 linked rows, synthetic), so Casa is the only real ground truth. Personal ids are
masked below: `<holder_cpf>` = the account holder's CPF, `<company_cnpj>` = the company's CNPJ,
and the Itaú account number shows as `…946-6`.

## Answer in one paragraph

Yes, but only when the bank's counterparty id is used, not with amount and date alone. Amount
plus date (±3 days) gives 491 candidate pairs and 77 of them link the wrong accounts (84%
edge precision). Even keeping only unambiguous one-to-one pairs, 7 of 280 are wrong. The typical
mistake is the "money chain": Itaú → Nubank → Nubank card on the same day for the same amount,
where amount+date pairs the Itaú outflow with the card payment. Requiring the payer/receiver id
on at least one leg to point at the other account, with neither leg pointing somewhere else,
leaves 415 candidates with 1 wrong one. Auto-linking only mutual-best pairs then gives
**329 links, 0 wrong (precision 100%), recall 329/344 = 95.6%**. The other 15 are same-day,
same-amount ties between the same two accounts, so any pairing order is right at the account
level. The same check also catches **4 wrong links among the 341 existing ones**.

## Accounts

| Account | Type | Source | Rows | History |
|---|---|---|---|---|
| Nubank Conta Corrente | checking | Pluggy (864/865 rows have raw_payload) | 865 | 2023-11-06 … 2026-11-26 |
| Nubank Cartão | creditCard | Pluggy | 2,484 | 2023-10-03 … |
| Itau Conta Corrente | checking | Pluggy | 508 | **2025-12-11** … |
| Itau Cartão | creditCard | Pluggy | 487 | **2026-06-30** … |
| Empresa | checking | **YNAB import** (`import_id` = `YNAB:…`), no bank ids | 34 | **2026-10-05** … |

There is no stored account-number metadata. `connections` only has institution and status,
`connection_events` is empty, and `accounts` has no bank/branch/number columns. Each Pluggy row
carries only the holder's document as its **own** side (payer on OUT, receiver on IN: always
`<holder_cpf>`, never a bank, branch or number). So an account's fingerprint can only be learned
from how **other** accounts' rows describe it.

## 1. Ground truth: the 341 linked pairs

| Pair (OUT → IN) | Pairs | Same day | 1 day | >1 day | First … last |
|---|---|---|---|---|---|
| Nubank CC → Nubank Cartão | 267 | 251 | 16 | 0 | 2023-11-17 … 2026-11-26 |
| Itaú CC → Nubank CC | 48 | 47 | 1 | 0 | 2025-12-12 … 2026-11-03 |
| Empresa → Itaú CC | 13 | 13 | 0 | 0 | 2026-10-05 … |
| Nubank CC → Itaú CC | 6 | 6 | 0 | 0 | 2026-02-12 … |
| Itaú CC → Itaú Cartão | 4 | 4 | 0 | 0 | 2026-08-01 … |
| Empresa → Nubank CC | 3 | 3 | 0 | 0 | 2026-10-25 … |

- Amounts match exactly in **341/341**. No pair is more than **1 day** apart, so ±3 days is
  already loose.
- 339 links came in with the YNAB import (no `transfer_links` row). 2 were made by the app's
  matcher (`transfer_links.method='auto'`, Empresa → Nubank/Itaú on 2026-11-26).
- Fields present on each leg (counts: doc / bank code / account number):

| Pair | OUT leg counterparty | IN leg counterparty | OUT text "Pagamento de fatura" | IN card-payment signature |
|---|---|---|---|---|
| Nubank CC → Nubank Cartão (267) | 1/1/1 | 0/0/0 | 266 | 267 |
| Itaú CC → Nubank CC (48) | 48/22/**0** | 48/48/**48** | 0 | 0 |
| Empresa → Itaú CC (13) | none (YNAB) | 13/13/0 | 0 | 0 |
| Nubank CC → Itaú CC (6) | 5/5/5 | 6/4/0 | 1 | 0 |
| Itaú CC → Itaú Cartão (4) | 4/4/0 | 0/0/0 | 4 | 4 |
| Empresa → Nubank CC (3) | none | 3/3/3 | 0 | 0 |

What each bank sends:
- **Nubank** sends the counterparty's full bank / branch / account / doc.
- **Itaú** sends the doc. Before June 2026 it sent no bank code; since 2026-06-10 it sends one.
  It never sends a branch or account number.
- **Card legs** carry no ids at all.

### 1a. Existing links that the ids contradict (4 of 341, all from the YNAB import)

| Date | Linked OUT | Linked IN | Why it is wrong | Right pairing |
|---|---|---|---|---|
| 2025-04-16 | Nubank CC "Transferência enviada\|C. B. de A. G." R$500 (third-party PIX) | Nubank Cartão "Pagamento recebido" | OUT receiver is a third party | the unlinked Nubank CC "Pagamento de fatura" R$500 that same day |
| 2026-03-12 | Nubank CC "Pagamento de fatura" R$35,000 | Itaú CC "PIX TRANSF YURI FR12/03" | IN payer is `<company_cnpj>` (Empresa, before Empresa's history) | OUT ↔ unlinked Nubank Cartão "Pagamento recebido" R$35,000; Itaú IN = from Empresa (outside history) |
| 2026-08-16 | Itaú CC "Pix enviado NAIR D. DE S." R$1,000 (receiver bank 237, third-party CPF) | Nubank CC IN from 341/9395/…946-6 | OUT is a payment to a person | Nubank IN ↔ Itaú "Pix enviado Yuri freire lima" (receiver 260 + holder) |
| 2026-08-16 | Itaú CC "Pix enviado Yuri freire lima" R$1,000 | Nubank CC IN 2026-08-15 from `<company_cnpj>` 301/0001/… | IN came from Empresa | see previous row |

The **corrected truth** used below is 341 − 4 + 3 corrected pairs = **340**, plus the 4
unlinked Empresa → Nubank pairs of 2026-11-21…25 (the "suggested" ones: Empresa OUT and a Nubank
IN whose payer is the company account). That makes **344 true transfers**.

## 2. Account fingerprints (learned from the other side)

| Owned account | How others see it | Seen on | Confidence |
|---|---|---|---|
| Itaú CC | bank **341**, branch **9395**, account **…946-6**, doc `<holder_cpf>` | Nubank rows (136) | strong: a full account id |
| Nubank CC | bank **260** + `<holder_cpf>` (or doc only before 2026-06) | Itaú rows (52) | medium: bank + holder, no account number. The holder also has another Nubank account (260/0001/…041-7) that Itaú could not tell apart |
| Empresa | bank **301**, branch 0001, account …242-4, doc `<company_cnpj>` (Itaú: 301 + CNPJ, or CNPJ only) | Nubank (50), Itaú (45) | strong: the CNPJ is unique to this account |
| Itaú Cartão | receiver 341 + a second CPF on "Pagamento de fatura" | Itaú CC (6) | medium |
| Nubank Cartão | none (receiver is null on "Pagamento de fatura") | — | text signature only |

The holder's own accounts **outside the budget**, all with `<holder_cpf>`: banks 336 (2 ids),
348, 380, 323, 508, 542, 0500/…, and another Nubank account (260/…041-7). Together that is **24
rows** (Nubank 19, Itaú → 380 5). Any rule that keys on "the holder's CPF" alone would wrongly
pull these in as budget transfers.

## 3. Candidate rules over all Casa rows

Candidates: every OUT x and IN y in different accounts with `y.amount = -x.amount` and
`|date| ≤ W`. Labels: **TP** = in corrected truth. **Account-wrong** = the pair links accounts
that the truth does not link for these rows. Precision is counted at the account level, because
same-day duplicates between the same two accounts are interchangeable.

- (a) amount + date only.
- (b) also require: the OUT counterparty id = the IN account's fingerprint **or** the IN payer id
  = the OUT account's fingerprint, **and** no leg points elsewhere (third party, own account
  outside the budget, a different owned account). A card IN counts only when the OUT is a
  same-bank card bill payment.
- (b\*) = (b) plus: a bill-payment OUT may only pair with a card-payment IN ("Pagamento
  recebido" / `PAGAMENTO_FATURA`). This drops one "Crédito de atraso" false pair.

| Rule | ±days | Candidate pairs | Account-correct | Account-wrong | Edge precision | Unique 1:1 (wrong) | Mutual-best auto-links (wrong) | True pairs reachable |
|---|---|---|---|---|---|---|---|---|
| a | 1 | 432 | 374 | 58 | 86.6% | 267 (4) | 277 (4) | 344/344 |
| a | 3 | 491 | 414 | 77 | 84.3% | 252 (7) | 280 (7) | 344/344 |
| a | 5 | 528 | 438 | 90 | 83.0% | 241 (7) | 280 (7) | 344/344 |
| b | 1 | 375 | 374 | 1 | 99.7% | 313 (0) | 329 (0) | 344/344 |
| b | 3 | 416 | 414 | 2 | 99.5% | 287 (0) | 329 (0) | 344/344 |
| b | 5 | 440 | 438 | 2 | 99.5% | 278 (0) | 329 (0) | 344/344 |
| **b\*** | **3** | **415** | **414** | **1** | **99.8%** | 288 (0) | **329 (0)** | 344/344 |

"Mutual-best" = the pair with the smallest date gap for both rows, with no tie. Under (a), 108
rows (±3) have at least one wrong-account option. Under (b\*) only 2 do. The one remaining (b\*)
wrong candidate is a **duplicate row in Empresa** (two R$8,000 PIX on 2026-10-25, one already
linked, the other to an own account outside the budget). It is a tie, so it is never
auto-linked.

### Amount + date false positives (rule a, ±3), concrete

- **Money chain (most common).** Itaú CC "Pix enviado Yuri freire lima" R$5,000 on 2026-06-10,
  06-12, 06-15, 06-17, 06-20 each match the Nubank Cartão "Pagamento recebido" for the same
  amount: the user moves money to Nubank, then pays the card. The same happens on 2025-12-21
  (R$130,000), 2026-07-01 (R$30,000), 2026-10-20/21/24, and so on. Empresa → Nubank Cartão
  happens the same way (2026-10-25 R$8,000, 2026-11-21…25).
- **Card purchase vs income.** Nubank Cartão "Promo Farma" −R$3,000 (2024-05-15) ↔ Nubank CC IN
  from Porto Seguro. "Amazon Marketplace" −R$7,000 (2024-09-24) ↔ Nubank CC "Outro". Itaú
  Cartão "Dpen" −R$1,000 ↔ a Nubank CC IN. "Github" −R$0.01 ↔ Itaú interest income. 8 such
  pairs in total, each one-to-one, so a "unique only" rule would auto-link them.
- **Third-party payment vs own transfer.** Itaú "PIX TRANSF EDSON B19/12" R$5,452 ↔ Nubank IN
  from Itaú (the real partner is another Itaú row). "PIX TRANSF MADEIRA11/02" R$280,000.
  "CORACAO12/03". "Pix enviado NAIR…" (already wrongly linked in the data).
- **Investments.** Nubank CC "Aplicação em CDB" R$7,000 ↔ Nubank Cartão payment (2024-06-11).

### (c) Counterparty id alone (other leg missing)

| Row account | Dir | Id points to | Rows | Linked | Mirror within ±3d | No mirror, **before** target's history | No mirror, inside history |
|---|---|---|---|---|---|---|---|
| Nubank CC | IN | Itaú CC | 129 | 47 | 47 | **82** (2024-11-29 … 2025-12-08) | 0 |
| Nubank CC | OUT | Itaú CC | 7 | 5 | 5 | 2 | 0 |
| Nubank CC | IN | Empresa | 50 | 4 | 7 | **43** | 0 |
| Itaú CC | IN | Empresa | 45 | 14 | 13 | **32** | 0 |
| Itaú CC | IN/OUT | Nubank CC | 25 | 25 | 25 | 0 | 0 |
| Itaú CC | OUT | Itaú Cartão | 6 | 4 | 4 | 1 | 1 (2026-06-30, card's first day) |
| Nubank CC | OUT | Nubank Cartão | 268 | 267 | 268 | 0 | 0 |

When the id names an owned account and the date falls inside that account's history, the
mirror row exists in **100%** of cases (the single exception is on the card's first day of
history). Every orphan is a **history gap**: 157 rows dated before the target account starts.
The rows with "doc = holder but a different bank/account" (24) are **own accounts outside the
budget**, and none of them has a mirror. So the id alone is enough to classify a row: "transfer
to X" when X's history covers the date, otherwise "transfer to X, before tracking", or
"outside budget" when the id is not an owned account.

## 4. Card bill payments

- **Nubank**: checking OUT "Pagamento de fatura" (Pluggy category "Transfers",
  `operationTypeAdditionalInfo=PAGAMENTO_FATURA`, receiver **null**) ↔ card IN "Pagamento
  recebido" (Pluggy reports it as a CREDIT with a negative amount, so the app's sign
  normalisation matters). 267 linked, all within 1 day. 16 of them post the next day.
- **Itaú**: checking OUT "Pagamento de fatura … Personnalite" (category "Credit card payment",
  receiver 341 + CPF) ↔ card IN "Pagamento recebido" (`operationType=PAGAMENTO_FATURA`,
  `creditCardMetadata.billId`). 4 linked, all same day. Two earlier payments (2026-05-31,
  2026-06-30) have no card leg: the card's history starts 2026-06-30.
- Unpaired card-payment INs: 4 Nubank card payments in 2023-10/11 (before Nubank CC history), and
  the 2026-03-12 R$35,000 one that the import mislinked (§1a).
- Card INs that are **not** payments: 144 on Nubank and 13 on Itaú (refunds, "DESCONTO NA
  FATURA", "CREDITO DE IOF", "Crédito de atraso"). These must not match a bill payment, which
  is why (b\*) exists.
- Verdict: with the text/operation signature on both sides, same bank, exact amount and ≤1
  day, these pair reliably (271/271 true pairs found, 0 wrong after the b\* restriction). Card
  rows never carry ids, so this signature is the only signal they have.

## 5. Manual / non-synced rows

- **Empresa** (34 rows) is the only non-synced account. It came from the YNAB import, with no
  `raw_payload` and no bank ids:
  - 16 OUTs are linked transfers (payee "Transfer : Itau/Nubank Conta Corrente",
    `transfer_account_id` set, `transfer_transaction_id` set, no category).
  - 7 more OUTs have payee "YURI FREIRE LIMA" (memo "PIX") and are unlinked. 4 of them are the
    true Empresa → Nubank transfers of 2026-11-21…25. Their identical amounts (2× R$3,000,
    2× R$1,000) make 2×2 ties, which is why the matcher only suggests them. The other 3
    (10-25 duplicate R$8,000, 11-06 R$12,690, 11-10 R$10,000) have no counterpart in any
    account, so they went to an own account outside the budget.
  - The rest are taxes, prepaid card purchases, income from the employer (IN), and 2
    reconciliation adjustments.
- Each synced account also has 1 non-synced row: "Reconciliation Adjustment" (memo "auto",
  2026-11-26). None of these is a transfer.
- Pairing a manual leg depends entirely on the synced leg's payer id: Empresa's CNPJ. That
  worked in 16/16 links plus the 4 suggestions.

## 6. Learning identities from confirmed links (proposal: bind counterparty id → owned account on the payee)

Identity key used in the replay: `bank/branch/account` when the account number is present,
otherwise `bank/doc:<doc>` (`?` = no bank code). The history was replayed in date order. The
first confirmed link for a key binds it to the partner account; later rows with that key are
then auto-matched.

| Identity key | Bound to | Bound on | Rows | First link (user confirms) | Later: correct | Later: wrong account | Later: no other leg | Rows before binding |
|---|---|---|---|---|---|---|---|---|
| 341/9395/…946-6 | Itaú CC | 2025-12-12 | 136 | 1 | 51 | 0 | 0 | 84 |
| 301/0001/…242-4 | Empresa | 2026-10-25 | 50 | 1 | 6 | 0 | 0 | 43 |
| 301/doc:`<company_cnpj>` | Empresa | 2026-10-05 | 30 | 1 | 12 | 0 | 0 | 17 |
| ?/doc:`<holder_cpf>` | Nubank CC | 2025-12-12 | 27 | 1 | 26 | 0 | 0 | 0 |
| 260/doc:`<holder_cpf>` | Nubank CC | 2026-06-10 | 25 | 1 | 24 | 0 | 0 | 0 |
| 341/doc:(card CPF) | Itaú Cartão | 2026-08-01 | 5 | 1 | 3 | 0 | 0 | 1 |

1. **Replay.** 6 confirmations would auto-match **122 later rows, 0 wrong, 0 without a
   partner**. The 145 rows before binding are all history gaps (dated before the bound
   account's first row). If bindings are applied retroactively they become "transfer to X,
   before tracking", so the rule needs the history-start check from §3c.
2. **Stability.** Every key maps to exactly **one** owned account across the whole history
   (`n_bound_accounts = 1` for all 6). Payee names do **not** work as keys:

| Bank payee text | Distinct identities | Rows | Where they really go |
|---|---|---|---|
| Transferência Recebida\|YURI FREIRE LIMA | 3 | 131 | Itaú CC; XP (348); 0500/… (both own accounts outside the budget) |
| Transferência enviada\|YURI FREIRE LIMA | 4 | 13 | Itaú CC; C6 (336); XP (348); 542 |
| Transferência Recebida\|Yuri Freire Lima | 3 | 3 | other Nubank; 323; C6, all outside |
| Transferência enviada\|Yuri Freire Lima | 2 | 4 | Itaú CC; C6 |
| Transferência Recebida | 2 | 4 | other Nubank; 508 |

   Itaú payee texts also embed the date ("PIX TRANSF YURI FR19/12", 41 of 102 holder/company
   rows), so each one is a new payee. Also, once a row is linked its payee becomes "Transfer :
   X", so the original text is lost. Key on the counterparty account id, not on the payee name.
3. **Key drift.** Itaú started sending the bank code in June 2026. The same counterparty showed
   up as `?/doc:<holder_cpf>` and later `260/doc:<holder_cpf>`, and `?/doc:<company_cnpj>`
   (15 rows, 2025-12-19 … 2026-05-31, all before Empresa's history) and later
   `301/doc:<company_cnpj>`. An exact-match key needs a second confirmation after a format
   change. A compatible match (equal doc; bank/branch/account must agree only when both sides
   have them) avoids that. A **doc-only** key for the holder's CPF is risky: the holder has 9+
   own accounts outside the budget. Use it only as support for amount+date, never alone.
4. **Rows with no counterparty id.** 501 synced checking rows (268 of them true transfers:
   Nubank "Pagamento de fatura" with a null receiver) plus **all 2,971 card rows**. Of the 344
   true transfers, 128 legs have an id and 268 rely on the card-payment text. Fallback for these:
   - the bill-payment signature (OUT "Pagamento de fatura" / "Credit card payment" ↔ same-bank
     card IN "Pagamento recebido" / `PAGAMENTO_FATURA`, exact amount, ≤1 day, mutual-best);
   - for boletos and other id-less rows, amount+date only as a **suggestion**, never auto.

## Rule that would be reliable

Auto-link OUT x (account A) with IN y (account B) when all of these hold:

1. amounts are exactly opposite and the dates are ≤ 3 days apart (all real pairs are ≤ 1 day);
2. **support**: x's receiver id matches B's fingerprint, **or** y's payer id matches A's
   fingerprint, **or** (card bill payment) x has the bill-payment signature, B is the
   same-bank card, and y is a card-payment IN;
3. **no contradiction**: neither leg's id points to a third party, to an own account outside
   the budget, or to a different owned account;
4. the pair is **mutual-best** (smallest date gap for both rows, no tie). Same-day ties between
   the same two accounts can be paired in timestamp order.

Fingerprints are learned from confirmed links and stored on the payee/account: full
bank/branch/account where available, otherwise bank + doc, with a compatible match.

Measured on Casa (344 true transfers): **precision 329/329 = 100%, recall 329/344 = 95.6%**
for strict mutual-best. Adding tie resolution between the same two accounts brings account-level
recall to 344/344. Amount + date alone at ±3 days scores **97.5% precision / 79.4% recall** in
the same mutual-best setting, with 84% edge precision, and it reproduces the import's kind of
mistakes. An id that names an owned account but has no mirror is, in this data, always a history
gap (157 rows) and never a missing link. A holder-CPF id that names any other bank is an own
account outside the budget (24 rows).

## SQL

Run through a read-only wrapper:
`( echo "set default_transaction_read_only = on; begin read only;"; cat q.sql; echo "; rollback;" ) | container exec -i budget-postgres psql -U postgres -d budgetnew_dev`.
`:'holder_cpf'`, `:'company_cnpj'` and `:'itau_acct'` stand for the literals that were used.

### Base: every Casa row with its counterparty claim (`claims.sql`)

```sql
with acct as (
  select id, name, type, case when name like 'Nubank%' then 'Nubank Cartão' when name like 'Itau%' then 'Itau Cartão' end card_of_bank
    from accounts where budget_id='b35979ff-cce2-4226-9d70-bfc8b45bf1ec' and not deleted),
span as (select account_id, min(date) h0, max(date) h1 from transactions where budget_id='b35979ff-cce2-4226-9d70-bfc8b45bf1ec' and not deleted group by 1),
f as (
select t.id, a.name acc, a.type atype, a.card_of_bank, t.account_id, t.amount, t.date, t.transfer_transaction_id peer,
  r->>'category' pcat, r->>'operationType' op, r->>'description' descr,
  case when t.amount<0 then r->'paymentData'->'receiver' else r->'paymentData'->'payer' end cp,
  ct.raw_payload is not null synced
from transactions t join acct a on a.id=t.account_id
left join connection_transactions ct on ct.transaction_id=t.id
left join lateral (select ct.raw_payload r) z on true
where t.budget_id='b35979ff-cce2-4226-9d70-bfc8b45bf1ec' and not t.deleted and not t.upcoming and t.amount<>0),
g as (select f.*, cp->>'routingNumber' cb, cp->>'branchNumber' cbr, cp->>'accountNumber' cacct, cp->'documentNumber'->>'value' cdoc from f),
c as (select g.*,
  case
    when atype='creditCard' then case when amount>0 and (op='PAGAMENTO_FATURA' or descr ilike 'Pagamento recebido%') then 'card-payment-in' else 'none' end
    when amount<0 and (descr ilike 'Pagamento de fatura%' or pcat='Credit card payment') then card_of_bank
    when cdoc=:'company_cnpj' then 'Empresa'
    when cacct=:'itau_acct' or (cb='341' and cdoc=:'holder_cpf') then 'Itau Conta Corrente'
    when cb='260' and cdoc=:'holder_cpf' and cacct is null then 'Nubank Conta Corrente'
    when cdoc=:'holder_cpf' and cb is null and cacct is null then 'own:unknown'
    when cdoc=:'holder_cpf' then 'own:outside'
    when cdoc is not null then 'third-party'
    else 'none' end claim0
  from g),
cl as (select c.*, case when claim0=acc then 'own:outside' else claim0 end claim from c)
```

### Rules a / b / b\* and labels (`eval.sql`, appended to `claims.sql`)

```sql
, gt as (select x.id xid, x.peer yid, x.claim xc, y.claim yc, x.acc xa, y.acc ya from cl x join cl y on y.id=x.peer where x.amount<0),
ct as (
  select xid, yid from gt
   where xc in (ya,'none','own:unknown') and yc in (xa,'none','own:unknown','card-payment-in') and not (yc='card-payment-in' and xc<>ya)
  union all values ('f4ba4c38-1af4-4cd2-b65b-d3af2d4eb49b'::uuid,'05eab43b-5567-49d7-b18a-7be27af7b7e4'::uuid),
                   ('d040ab0e-bcf3-4340-a6e1-7fbdfca81400','40bb26b1-9644-4437-90c9-f22a02c4d637'),
                   ('7838dc2a-8e3d-4df2-90e9-2288a63acf70','6537bae4-eb68-4ef3-ba34-4534f7d7e278')),
ctrow as (select xid id, yid partner from ct union all select yid, xid from ct),
w(d) as (values (1),(3),(5)),
e0 as (
  select w.d, x.id xid, y.id yid, x.acc xa, y.acc ya, x.atype xt, y.atype yt, x.claim xc, y.claim yc, x.date xd, y.date yd, x.amount amt, x.descr xdescr, y.descr ydescr
    from w join cl x on x.amount<0 join cl y on y.amount=-x.amount and y.account_id<>x.account_id and abs(y.date-x.date)<=w.d),
e1 as (select 'a' r, e0.* from e0
       union all
       select 'b' r, e0.* from e0
        where (xc=ya or yc=xa)
          and xc in (ya,'none','own:unknown') and yc in (xa,'none','own:unknown','card-payment-in')
          and not (yc='card-payment-in' and xc<>ya)
       union all
       select 'b*' r, e0.* from e0
        where (xc=ya or yc=xa)
          and xc in (ya,'none','own:unknown') and yc in (xa,'none','own:unknown','card-payment-in')
          and not (yc='card-payment-in' and xc<>ya) and not (xc like '%Cartão' and yc<>'card-payment-in')),
e as (select e1.*,
        count(*) over (partition by r,d,xid) dx, count(*) over (partition by r,d,yid) dy,
        exists(select 1 from ct where ct.xid=e1.xid and ct.yid=e1.yid) tp,
        exists(select 1 from ctrow c where c.id in (e1.xid,e1.yid)) touches_truth
      from e1),
lab as (select e.*, case when tp then 'TP'
                         when touches_truth then 'FP-conflict'
                         when xt='creditCard' then 'FP-card-purchase'
                         when xc not in (ya,'none','own:unknown') or yc not in (xa,'none','own:unknown','card-payment-in') or (yc='card-payment-in' and xc<>ya) then 'FP-id-contradicts'
                         else 'unlabelled' end lbl from e)
```

### Account-level metrics, mutual-best (`final.sql`, appended to the two above)

```sql
, truth as (select xid, yid from ct union all select x.id, y.id from cl x join cl y on y.acc='Nubank Conta Corrente' and y.claim='Empresa' and y.amount=-x.amount and y.peer is null and abs(y.date-x.date)<=3 where x.acc='Empresa' and x.peer is null and x.date>='2026-11-21'),
tpacc as (select t.xid, t.yid, x.account_id xacc, y.account_id yacc from truth t join cl x on x.id=t.xid join cl y on y.id=t.yid),
lab2 as (select lab.*, xo.account_id xaid, yo.account_id yaid,
   (exists(select 1 from tpacc where tpacc.xid=lab.xid and tpacc.yacc=yo.account_id) and exists(select 1 from tpacc where tpacc.yid=lab.yid and tpacc.xacc=xo.account_id)) acct_ok
   from lab join cl xo on xo.id=lab.xid join cl yo on yo.id=lab.yid),
amb as (select lab2.*, case when min(yaid::text) over (partition by r,d,xid)=max(yaid::text) over (partition by r,d,xid) then 1 else 2 end xn_acc, case when min(xaid::text) over (partition by r,d,yid)=max(xaid::text) over (partition by r,d,yid) then 1 else 2 end yn_acc,
          min(abs(yd-xd)) over (partition by r,d,xid) mx, min(abs(yd-xd)) over (partition by r,d,yid) my from lab2),
amb2 as (select amb.*, count(*) filter (where abs(yd-xd)=mx) over (partition by r,d,xid) nx, count(*) filter (where abs(yd-xd)=my) over (partition by r,d,yid) ny from amb)
select r rule, d days, count(*) edges, count(*) filter (where acct_ok) ok, count(*) filter (where not acct_ok) wrong,
  round(100.0*count(*) filter (where acct_ok)/count(*),1) edge_precision,
  count(*) filter (where dx=1 and dy=1) uniq, count(*) filter (where dx=1 and dy=1 and not acct_ok) uniq_wrong,
  count(*) filter (where abs(yd-xd)=mx and abs(yd-xd)=my and nx=1 and ny=1) mbest, count(*) filter (where abs(yd-xd)=mx and abs(yd-xd)=my and nx=1 and ny=1 and not acct_ok) mbest_wrong,
  count(distinct xid) filter (where xn_acc=1 and yn_acc=1) acct_unamb_out_rows, count(distinct xid) filter (where xn_acc=1 and yn_acc=1 and not acct_ok) acct_unamb_wrong,
  (select count(*) from truth) truth_pairs,
  (select count(*) from truth t where exists(select 1 from amb2 a where a.r=amb2.r and a.d=amb2.d and a.xid=t.xid and a.xn_acc=1 and a.yn_acc=1 and a.acct_ok)) truth_covered_unamb
from amb2 group by 1,2 order by 1,2;
```

### Identity-learning replay (`learn.sql`, appended to `claims.sql`)

```sql
, gt as (select x.id xid, x.peer yid, x.claim xc, y.claim yc, x.acc xa, y.acc ya from cl x join cl y on y.id=x.peer where x.amount<0),
ct as (
  select xid, yid from gt
   where xc in (ya,'none','own:unknown') and yc in (xa,'none','own:unknown','card-payment-in') and not (yc='card-payment-in' and xc<>ya)
  union all values ('f4ba4c38-1af4-4cd2-b65b-d3af2d4eb49b'::uuid,'05eab43b-5567-49d7-b18a-7be27af7b7e4'::uuid),
                   ('d040ab0e-bcf3-4340-a6e1-7fbdfca81400','40bb26b1-9644-4437-90c9-f22a02c4d637'),
                   ('7838dc2a-8e3d-4df2-90e9-2288a63acf70','6537bae4-eb68-4ef3-ba34-4534f7d7e278')),
pa as (select c.xid id, y.acc pacc from ct c join cl y on y.id=c.yid union all select c.yid, x.acc from ct c join cl x on x.id=c.xid
       union all select id, 'Empresa' from cl where acc='Nubank Conta Corrente' and claim='Empresa' and peer is null and date>='2026-11-21'),
k as (select cl.*, pa.pacc,
        case when cacct is not null then coalesce(cb,'?')||'/'||coalesce(cbr,'?')||'/'||cacct
             when cdoc is not null then coalesce(cb,'?')||'/doc:'||cdoc end ikey
      from cl left join pa on pa.id=cl.id where cl.atype='checking' and cl.synced),
bind as (select ikey, pacc bound_to, min(date) bdate from k where ikey is not null and pacc is not null group by 1,2),
bind1 as (select distinct on (ikey) ikey, bound_to, bdate from bind order by ikey, bdate),
rep as (select k.*, b.bound_to, b.bdate,
   case when b.ikey is null then 'never bound'
        when k.date < b.bdate then 'before first link'
        when k.date = b.bdate and k.pacc = b.bound_to and not exists(select 1 from k k2 where k2.ikey=k.ikey and k2.pacc is not null and (k2.date<k.date or (k2.date=k.date and k2.id<k.id))) then 'the first link (user confirms)'
        when k.pacc = b.bound_to then 'auto: correct'
        when k.pacc is not null then 'auto: WRONG account'
        when exists(select 1 from cl o where o.acc=b.bound_to and o.amount=-k.amount and abs(o.date-k.date)<=3) then 'auto: mirror exists but unlinked'
        else 'auto: no other leg' end outcome
   from k left join bind1 b on b.ikey=k.ikey)
-- per key:
select ikey, (select count(distinct bound_to) from bind b where b.ikey=r.ikey) n_bound_accounts,
       max(bound_to), min(bdate), count(*),
       count(*) filter (where outcome='the first link (user confirms)'),
       count(*) filter (where outcome='auto: correct'),
       count(*) filter (where outcome='auto: WRONG account'),
       count(*) filter (where outcome='auto: no other leg'),
       count(*) filter (where outcome='before first link')
  from rep r where ikey in (select ikey from bind) group by 1 order by 5 desc;
```

### History-gap check for rule (c)

```sql
-- appended to claims.sql
, tgt as (select cl.*, a2.id tid, s.h0 from cl join acct a2 on a2.name=cl.claim
            join span s on s.account_id=a2.id where atype<>'creditCard')
select acc, case when amount<0 then 'OUT' else 'IN' end, claim, count(*), count(*) filter (where peer is not null),
  count(*) filter (where exists(select 1 from transactions o where o.account_id=tid and not o.deleted
                                and o.amount=-tgt.amount and abs(o.date-tgt.date)<=3)) has_mirror,
  count(*) filter (where not exists(select 1 from transactions o where o.account_id=tid and not o.deleted
                                and o.amount=-tgt.amount and abs(o.date-tgt.date)<=3) and date<h0) gap_before_history
from tgt group by 1,2,3;
```
