/**
 * Zero-sum budget engine (docs/budget-engine-spec.md). One pure entry point,
 * `computeBudgetMonth`, derives everything from `budget.transactions`,
 * `category.assigned` and account balances. It must not read
 * `category.activity`.
 *
 * One forward pass from the first ledger month to the requested month carries
 * per-category Available, per-payment-category Available and Ready to Assign
 * across each month boundary.
 */
import { isBalanceRowPayee } from "@shared/domain/category-needs";

import { monthOfDate, nextMonth } from "./format";
import { cardEnvelopeKey, isCardAccount, paymentEnvelopes } from "./payments";
import type { Account, Budget, Cents, MonthKey, Transaction } from "./types";

export interface CategoryMonth {
  assigned: Cents;
  activity: Cents;
  carryover: Cents;
  available: Cents;
  cashOverspend: Cents;
  creditOverspend: Cents; // both >= 0
}

export interface PaymentMonth {
  accountId: string;
  assigned: Cents; // this month
  funded: Cents; // funded by categorized spending this month (negative if net refunds)
  /** Moved here by last month's uncategorized card spending (R5). */
  fromUncategorized: Cents;
  payments: Cents; // net paid to the card this month (>= 0 normally)
  available: Cents; // cumulative, P1
  debt: Cents; // max(0, -working balance)
  underfunded: Cents; // R5: uncategorized card spending is charged at the rollover
}

/** One account's share of the automatic "uncategorized transactions" row. */
export interface UncategorizedPart {
  accountId: string;
  /** Positive spending on that account. */
  spend: Cents;
  /** Transactions with an uncategorized leg on that account. */
  count: number;
  /** How much of `spend` this month's rollover takes off next month's RTA. */
  swept: Cents;
}

/**
 * What made the automatic "uncategorized transactions" row: the transactions it
 * covers, their cash/card split, and what the policy did with Ready to Assign.
 * The count and the amount are read off the same counted legs, so the number
 * beside the name can never disagree with the money.
 */
export interface UncategorizedBreakdown {
  /** Distinct transactions with a leg in the row. */
  count: number;
  /** Positive uncategorized cash spending (the row's cash side). */
  cash: Cents;
  /** Positive uncategorized card spending (the row's credit side). */
  credit: Cents;
  /** Per cash account, largest spend first (budget-4u4d item 3). */
  accounts: UncategorizedPart[];
  /** Per card, largest spend first. */
  cards: UncategorizedPart[];
  /** Ready to Assign the policy takes from the NEXT month. */
  sweep: Cents;
}

/** The breakdown of a month with no uncategorized transaction (also the pre-load month). */
export const NO_BREAKDOWN: UncategorizedBreakdown = {
  count: 0,
  cash: 0,
  credit: 0,
  accounts: [],
  cards: [],
  sweep: 0,
};

export interface BudgetMonth {
  month: MonthKey;
  readyToAssign: Cents;
  /** Spending categories only, keyed by category id. */
  categories: Record<string, CategoryMonth>;
  /** Card payment envelopes keyed by payment category id, or `card:<accountId>` for a card with no category (P8). */
  payments: Record<string, PaymentMonth>;
  /**
   * The automatic "uncategorized transactions" row (YNAB, parity §3): every leg
   * whose category is null or no longer live, cash and card alike, in the month
   * it happened. `assigned` is always 0 (it cannot be assigned to), `available`
   * is negative for spending and is deducted from the NEXT month's Ready to
   * Assign, never from this one. It is never in `categories` or `payments`.
   */
  uncategorized: CategoryMonth;
  /**
   * The automatic "deleted categories" row (budget-vyk0): money still assigned
   * to a category that left the budget (soft delete). It is a real row of the
   * plan so the sums on the page add up to the cash; it is never in
   * `categories` or `payments`.
   */
  orphaned: CategoryMonth;
  /** How many transactions made `uncategorized`, and of what (budget-vzyx). */
  uncategorizedBreakdown: UncategorizedBreakdown;
}

/** Pseudo category id of the automatic "deleted categories" row. */
export const DELETED_CATEGORIES_ID = "deleted-categories";

/** Pseudo category id of the automatic "uncategorized transactions" row. */
export const UNCATEGORIZED_ID = "uncategorized";

/** Net signed cents per card account id. */
type CardNets = Map<string, Cents>;

/** Everything the ledger says about one month, before any rule is applied. */
interface MonthLedger {
  /** Balance rows on cash accounts, signed: money into or out of Ready to Assign. R4. */
  rtaCash: Cents;
  /** Uncategorized cash inflows (income, refunds from nobody in particular). R4. */
  cashIn: Cents;
  /** Uncategorized cash outflows, positive. R4. */
  cashOut: Cents;
  /** Card id -> uncategorized spending on that card, gross outflows, positive. R5. */
  cardOut: CardNets;
  /** Card id -> net of every uncategorized leg on that card, both signs. R5. */
  uncatCardNet: CardNets;
  /** Spending category id -> net on cash accounts. */
  cashNet: Map<string, Cents>;
  /** Spending category id -> net per card. */
  cardNet: Map<string, CardNets>;
  /** Card id -> net paid to it from cash accounts (P2). */
  payments: CardNets;
  /** Card id -> change of the card's ledger balance (L1). */
  balanceDelta: CardNets;
  /** Transactions with a leg in the uncategorized row (cash outflow or card spend). */
  uncatTxns: number;
  /** Card id -> transactions with an uncategorized leg on that card. */
  uncatCardTxns: CardNets;
  /** Cash account id -> uncategorized cash outflow on it, positive. */
  cashOutByAccount: CardNets;
  /** Cash account id -> transactions with an uncategorized cash outflow on it. */
  uncatCashTxns: CardNets;
}


function addTo<K>(map: Map<K, Cents>, key: K, cents: Cents): void {
  map.set(key, (map.get(key) ?? 0) + cents);
}

function emptyLedger(): MonthLedger {
  return {
    rtaCash: 0,
    cashIn: 0,
    cashOut: 0,
    cardOut: new Map(),
    uncatCardNet: new Map(),
    cashNet: new Map(),
    cardNet: new Map(),
    payments: new Map(),
    balanceDelta: new Map(),
    uncatTxns: 0,
    uncatCardTxns: new Map(),
    cashOutByAccount: new Map(),
    uncatCashTxns: new Map(),
  };
}

const isCard = isCardAccount;

/** A transaction's category legs: its splits (L4), or itself. Signed net per leg. */
function legsOf(t: Transaction): { categoryId: string | null; net: Cents }[] {
  const parts = t.splits?.length ? t.splits : [{ categoryId: t.categoryId, outflow: t.outflow, inflow: t.inflow }];
  return parts.map((p) => ({ categoryId: p.categoryId, net: p.inflow - p.outflow }));
}

/**
 * An uncategorized leg is one whose category is null or no longer live — a
 * deleted category keeps its transaction rows and its assignment rows, but it
 * is still a real category in the engine (`Budget.deletedCategories`), so its
 * legs stay categorized and only a never-categorized leg lands here.
 *
 * Cash and card uncategorized legs both feed the automatic "uncategorized
 * transactions" row (parity §3), but they move different money: cash changes
 * the cash balance, card spending changes the card's balance only. Inflows and
 * outflows are kept apart per leg (budget-vyk0): an uncategorized cash inflow
 * is income and raises Ready to Assign, an uncategorized cash outflow spends
 * cash and is charged to the next month, and an uncategorized card INFLOW (a
 * statement credit) is not money this budget can assign — the purchase that
 * shares its month still shows as spending.
 *
 * The exception is a balance row on a card (spec R5): a card's Starting Balance
 * or Reconciliation Adjustment is debt with no cash behind it, so it is
 * uncounted here and only lowers the debt. On cash the same row is Ready to
 * Assign in its own month (R5), both signs.
 */

/** Fold the non-upcoming transactions into per-month ledgers (L1, L2, R4, R5, T1-T4). */
function buildLedgers(budget: Budget, spendingIds: ReadonlySet<string>): Map<MonthKey, MonthLedger> {
  const accounts = new Map(budget.accounts.map((a) => [a.id, a]));
  const ledgers = new Map<MonthKey, MonthLedger>();

  for (const t of budget.transactions) {
    const account = accounts.get(t.accountId);
    if (t.upcoming || !account?.onBudget) continue;
    const month = monthOfDate(t.date);
    let ledger = ledgers.get(month);
    if (!ledger) ledgers.set(month, (ledger = emptyLedger()));
    const card = isCard(account);
    const total = t.inflow - t.outflow;
    if (card) addTo(ledger.balanceDelta, account.id, total);

    // A rule-made transfer still waiting for its other side is money in flight
    // between budget accounts: like a linked transfer, it moves no category
    // and no Ready to Assign (budget-mit6).
    if (t.transferPending === 'waiting') continue;

    const counterpart = t.transferAccountId ? accounts.get(t.transferAccountId) : undefined;
    if (counterpart?.onBudget) {
      // T2/T3/P6: transfers between budget accounts only matter as a payment
      // seen from the card side, and only when the other side is cash.
      if (card && !isCard(counterpart)) addTo(ledger.payments, account.id, total);
      continue;
    }

    // L6: a balance row is decided by its payee, never by a stored category.
    // The register shows it as Ready to Assign, so a category id that travelled
    // with it is ignored: on cash it moves Ready to Assign (R5, both signs), on
    // a card it is debt with no cash behind it (a statement credit there never
    // spends nor funds anything — item 3, budget-vyk0).
    if (isBalanceRowPayee(t.payee)) {
      if (!card) ledger.rtaCash += total;
      continue;
    }

    // One flag per transaction: the row counts transactions, not legs, and a
    // transaction lives on one account, so its legs are all cash or all card.
    let inRow = false;
    for (const { categoryId, net } of legsOf(t)) {
      const live = categoryId !== null && spendingIds.has(categoryId);
      if (!live) {
        if (card) {
          // A statement credit is not money this budget can assign; only the
          // outflows are spending (R5). The signed net of both is what the row
          // still owes at the month's end, and so what may be charged
          // (budget-xxpr).
          addTo(ledger.uncatCardNet, account.id, net);
          if (net < 0) {
            addTo(ledger.cardOut, account.id, -net);
            inRow = true;
          }
        } else if (net > 0) {
          ledger.cashIn += net;
        } else {
          addTo(ledger.cashOutByAccount, account.id, -net);
          ledger.cashOut -= net;
          inRow = true;
        }
      } else if (card) {
        let nets = ledger.cardNet.get(categoryId);
        if (!nets) ledger.cardNet.set(categoryId, (nets = new Map()));
        addTo(nets, account.id, net);
      } else {
        addTo(ledger.cashNet, categoryId, net);
      }
    }
    if (inRow) {
      ledger.uncatTxns += 1;
      if (card) addTo(ledger.uncatCardTxns, account.id, 1);
      else addTo(ledger.uncatCashTxns, account.id, 1);
    }
  }
  return ledgers;
}

/**
 * What one uncategorized policy decides for a month. The month loop only
 * applies these numbers, so switching a policy means editing one function.
 */
interface UncategorizedCharge {
  /** Ready to Assign of this month. */
  rta: Cents;
  /** Ready to Assign lost at the rollover into the next month. */
  nextSweep: Cents;
  /** Activity and Available of the automatic row (it never carries). */
  row: Cents;
  /** The row's two overspend sides: the identity terms. */
  cashOverspend: Cents;
  creditOverspend: Cents;
}

/**
 * POLICY — uncategorized CASH legs (R4, R5). The one place the choice lives.
 *
 * Today, "spending waits for next month" (parity §3): an uncategorized cash
 * inflow is income in its own month; an uncategorized cash outflow spends cash
 * now, shows negative on the automatic row, and is charged to the NEXT month's
 * Ready to Assign.
 *
 * The other option, "charge at once": return
 * `{ rta: ledger.cashIn - ledger.cashOut, nextSweep: 0, row: 0, cashOverspend: 0, creditOverspend: 0 }`.
 * Then this month's Ready to Assign drops by the month's uncategorized cash
 * spending, the row reads 0 and nothing is swept; the identity still holds,
 * because Ready to Assign falls by exactly what the row's Available absorbed.
 */
function cashUncategorized(ledger: MonthLedger): UncategorizedCharge {
  return {
    rta: ledger.cashIn,
    nextSweep: ledger.cashOut,
    row: -ledger.cashOut,
    cashOverspend: ledger.cashOut,
    creditOverspend: 0,
  };
}

/**
 * POLICY — uncategorized CARD legs (R5, parity §3). The one place the choice
 * lives.
 *
 * Today, "the debt waits for next month": uncategorized card spending is debt
 * with no cash behind it, so it lowers the row's Available and backs it with
 * `creditOverspend` while THIS month's Ready to Assign stays put. What the row
 * left owing at the month's end — a purchase paid off inside the month, a
 * refund in the same month, or a card in credit leaves none — is charged at the
 * rollover: the next month's Ready to Assign loses it and that card's payment
 * envelope gains it, so the identity still holds with the money sitting on the
 * row that will pay it. Observed in YNAB: the row is untouched in its own month
 * and the next month's Ready to Assign drops by the amount. Where that money
 * then shows is derived from I1, which needs a row to hold it: the card's
 * payment envelope.
 *
 * The charge is what the envelope does NOT already cover. Money on that
 * envelope — funded by a categorized purchase on the same card, or assigned to
 * it — already pays that debt, so charging the row on top of it would take the
 * same money out of Ready to Assign twice (budget-xxpr review). Hence the cap
 * is `underfunded`, not the card's debt.
 *
 * The other option, "charge at once": give the month
 * `{ rta: -cardSpend, nextSweep: 0, row: 0, cashOverspend: 0, creditOverspend: 0, swept: empty }`.
 * Then this month's Ready to Assign drops by that spending and the row reads 0.
 */
function cardUncategorized(
  ledger: MonthLedger,
  uncoveredByCard: CardNets,
): UncategorizedCharge & { swept: CardNets } {
  let cardSpend = 0;
  const swept: CardNets = new Map();
  for (const [cardId, spend] of ledger.cardOut) {
    cardSpend += spend;
    // `spend` is gross outflow, so a refund can leave a card owing less than it
    // spent; only what the month's own uncategorized legs left owing is charged
    // (never more than was spent), and only as far as the envelope does not
    // already cover it.
    const netOut = Math.max(0, -(ledger.uncatCardNet.get(cardId) ?? 0));
    const owed = Math.min(netOut, uncoveredByCard.get(cardId) ?? 0);
    if (owed > 0) addTo(swept, cardId, owed);
  }
  let nextSweep = 0;
  for (const owed of swept.values()) nextSweep += owed;
  return { rta: 0, nextSweep, row: -cardSpend, cashOverspend: 0, creditOverspend: cardSpend, swept };
}

/**
 * One row's account parts, largest spend first (ties: lowest id), each with the
 * transactions that put money there and how much of it is charged at the
 * rollover — cash accounts and cards are split the same way, so both come
 * through here (budget-4u4d item 3, budget-xxpr).
 */
function partsBySpend(spend: CardNets, counts: CardNets, swept: CardNets): UncategorizedPart[] {
  return [...spend]
    .map(([accountId, cents]) => ({
      accountId,
      spend: cents,
      count: counts.get(accountId) ?? 0,
      swept: swept.get(accountId) ?? 0,
    }))
    .sort((a, b) => b.spend - a.spend || (a.accountId < b.accountId ? -1 : 1));
}

/** S7: split `credit` over cards by net spend; floor division, leftover to the largest spend (ties: lowest id). */
function splitCreditOverspend(spends: [string, Cents][], credit: Cents): Map<string, Cents> {
  const totalSpend = spends.reduce((sum, [, spend]) => sum + spend, 0);
  const shares = new Map<string, Cents>();
  let assigned = 0;
  for (const [id, spend] of spends) {
    const share = Number((BigInt(credit) * BigInt(spend)) / BigInt(totalSpend));
    shares.set(id, share);
    assigned += share;
  }
  const [largest] = [...spends].sort(([idA, a], [idB, b]) => b - a || (idA < idB ? -1 : 1));
  addTo(shares, largest[0], credit - assigned);
  return shares;
}

interface CategoryOutcome {
  view: CategoryMonth;
  /** Per card: spending moved into its payment category (S1/S2/S6). */
  funded: CardNets;
  /** Available carried into the next month (S4). */
  carry: Cents;
}

/** Apply S1-S6 to one category's month totals. */
function settleCategory(carryover: Cents, assigned: Cents, cashNet: Cents, cardNets: CardNets): CategoryOutcome {
  const cardTotal = [...cardNets.values()].reduce((sum, n) => sum + n, 0);
  const available = carryover + assigned + cashNet + cardTotal;
  const funded: CardNets = new Map();
  const spends: [string, Cents][] = [];
  for (const [card, net] of cardNets) {
    if (net < 0) spends.push([card, -net]);
    else funded.set(card, -net); // S6: net refunds always leave the payment category
  }

  let creditOverspend = 0;
  let cashOverspend = 0;
  let credit = new Map<string, Cents>();
  if (available < 0) {
    const cardSpend = spends.reduce((sum, [, spend]) => sum + spend, 0);
    creditOverspend = Math.min(-available, cardSpend); // S2
    cashOverspend = -available - creditOverspend;
    if (creditOverspend > 0) credit = splitCreditOverspend(spends, creditOverspend);
  }
  for (const [card, spend] of spends) funded.set(card, spend - (credit.get(card) ?? 0));

  return {
    view: { assigned, activity: cashNet + cardTotal, carryover, available, cashOverspend, creditOverspend },
    funded,
    carry: Math.max(0, available),
  };
}

const zeroCategory = (assigned: Cents): CategoryMonth => ({
  assigned,
  activity: 0,
  carryover: 0,
  available: 0,
  cashOverspend: 0,
  creditOverspend: 0,
});

/**
 * First month with a non-upcoming transaction or an assignment (L3), if any. A
 * deleted category counts: its money was assigned in a real month and its row
 * must carry from there.
 */
function firstLedgerMonth(budget: Budget, ledgers: Map<MonthKey, MonthLedger>): MonthKey | undefined {
  const months = [...ledgers.keys()];
  for (const c of [...budget.categories, ...(budget.deletedCategories ?? [])]) {
    months.push(...Object.keys(c.assigned).map(Number));
  }
  return months.length > 0 ? Math.min(...months) : undefined;
}

export function computeBudgetMonth(budget: Budget, month: MonthKey): BudgetMonth {
  // P8: the only place the card link is resolved. A deleted payment category
  // still pays its card, so its money stays on the card's envelope (N5) instead
  // of moving to the deleted-categories row.
  const cardOf = new Map<string, Account>(paymentEnvelopes(budget)); // payment envelope key -> card
  const linkedCards = new Set([...cardOf.values()].map((a) => a.id));
  for (const a of budget.accounts) if (isCard(a) && !linkedCards.has(a.id)) cardOf.set(cardEnvelopeKey(a.id), a);
  const deleted = budget.deletedCategories ?? [];
  // Live spending categories, plus the ones that left the budget but still hold
  // money or spending (budget-vyk0). Both settle through the same rule, so
  // deleting a category changes no other figure; the deleted ones that no card
  // pays are reported only through the aggregate `orphaned` row.
  const spending = budget.categories.filter((c) => !cardOf.has(c.id));
  const settled = [...spending, ...deleted.filter((c) => !cardOf.has(c.id))];
  const liveIds = new Set(spending.map((c) => c.id));
  // Every category keeps its own legs, deleted ones included — a card's deleted
  // payment category above all, or its spending would turn into uncategorized
  // money. Only which row reports them differs.
  const spendingIds = new Set([...spending.map((c) => c.id), ...deleted.map((c) => c.id)]);
  const categoryById = new Map([...budget.categories, ...deleted].map((c) => [c.id, c]));
  const assignedIn = (id: string, m: MonthKey): Cents => categoryById.get(id)?.assigned[m] ?? 0;
  const ledgers = buildLedgers(budget, spendingIds);
  const first = firstLedgerMonth(budget, ledgers);

  const categoryCarry = new Map<string, Cents>();
  const paymentCarry = new Map<string, Cents>();
  const cardBalance = new Map<string, Cents>();
  /** Per card, the debt last month's row charged, ready for its envelope (R5). */
  let uncatFunding: CardNets = new Map();
  let rta = 0;
  let result: BudgetMonth = {
    month,
    readyToAssign: 0,
    categories: Object.fromEntries(spending.map((c) => [c.id, zeroCategory(0)])),
    payments: Object.fromEntries(
      [...cardOf].map(([id, card]) => [
        id,
        { accountId: card.id, assigned: 0, funded: 0, fromUncategorized: 0, payments: 0, available: 0, debt: 0, underfunded: 0 },
      ]),
    ),
    uncategorized: zeroCategory(0),
    orphaned: zeroCategory(0),
    uncategorizedBreakdown: NO_BREAKDOWN,
  };
  if (first === undefined || month < first) return result;

  for (let m = first; m <= month; m = nextMonth(m)) {
    const ledger = ledgers.get(m) ?? emptyLedger();
    const categories: Record<string, CategoryMonth> = {};
    const payments: Record<string, PaymentMonth> = {};
    const fundedByCard: CardNets = new Map();
    const orphaned = zeroCategory(0);
    let assignedTotal = 0;
    let nextSweep = 0; // cash overspend and negative payment Available leave RTA at rollover (S4, P5)

    for (const c of settled) {
      const outcome = settleCategory(
        categoryCarry.get(c.id) ?? 0,
        assignedIn(c.id, m),
        ledger.cashNet.get(c.id) ?? 0,
        ledger.cardNet.get(c.id) ?? new Map(),
      );
      categoryCarry.set(c.id, outcome.carry);
      assignedTotal += outcome.view.assigned;
      nextSweep += outcome.view.cashOverspend;
      for (const [card, cents] of outcome.funded) addTo(fundedByCard, card, cents);
      if (liveIds.has(c.id)) {
        categories[c.id] = outcome.view;
      } else {
        orphaned.assigned += outcome.view.assigned;
        orphaned.activity += outcome.view.activity;
        orphaned.carryover += outcome.view.carryover;
        orphaned.available += outcome.view.available;
        orphaned.cashOverspend += outcome.view.cashOverspend;
        orphaned.creditOverspend += outcome.view.creditOverspend;
      }
    }

    let released = 0; // P7: funded spending absorbed by a positive card balance returns to RTA
    for (const [id, card] of cardOf) {
      const assigned = assignedIn(id, m);
      const paid = ledger.payments.get(card.id) ?? 0;
      const balance = (cardBalance.get(card.id) ?? 0) + (ledger.balanceDelta.get(card.id) ?? 0);
      // P7: payments settle the month's spending last, so the balance the spending
      // is measured against excludes this month's payments.
      const candidate = fundedByCard.get(card.id) ?? 0;
      const funded = candidate > 0 ? Math.min(candidate, Math.max(0, paid - balance)) : candidate;
      released += candidate - funded;
      // R5: the debt last month's uncategorized row turned into, already paid for
      // out of this month's Ready to Assign.
      const fromUncategorized = uncatFunding.get(card.id) ?? 0;
      const available = (paymentCarry.get(id) ?? 0) + assigned + funded + fromUncategorized - paid; // P1
      const debt = Math.max(0, -balance);
      cardBalance.set(card.id, balance);
      paymentCarry.set(id, Math.max(0, available));
      assignedTotal += assigned;
      nextSweep += Math.max(0, -available);
      payments[id] = {
        accountId: card.id,
        assigned,
        funded,
        fromUncategorized,
        payments: paid,
        available,
        debt,
        underfunded: Math.max(0, debt - Math.max(0, available)), // P4
      };
    }

    // The "uncategorized transactions" row (parity §3). Its money movements are
    // the two policies' decision and are applied here and nowhere else. The card
    // side leaves this month's envelope alone: what the row left owing beyond
    // what the envelope already covers is charged at the rollover and lands on
    // that card's envelope in the next month.
    const cash = cashUncategorized(ledger);
    // P4's underfunded is exactly the debt the envelopes do not cover. The sum
    // below has ONE term per card because a payment envelope pays one card and a
    // card owns one envelope — `paymentEnvelopes` is one-to-one, whatever names
    // the categories drifted to or how many were deleted (payments.test.ts pins
    // it), so the same debt can never be counted twice.
    const uncoveredByCard: CardNets = new Map();
    for (const [id, p] of Object.entries(payments)) {
      const card = cardOf.get(id);
      if (card && p.underfunded > 0) addTo(uncoveredByCard, card.id, p.underfunded);
    }
    const cards = cardUncategorized(ledger, uncoveredByCard);
    // `|| 0` keeps the row at +0 (never -0): the page compares figures by value.
    const out = (cash.row + cards.row) || 0;
    const uncategorized: CategoryMonth = {
      assigned: 0,
      activity: out,
      carryover: 0,
      available: out,
      cashOverspend: cash.cashOverspend,
      creditOverspend: cards.creditOverspend,
    };
    nextSweep += cash.nextSweep + cards.nextSweep;

    // The row's own account of itself: the same legs that made its amount, and
    // the piece of Ready to Assign the policies' sweep took (budget-vzyx). The
    // cash and card sides are split per account so an account chip can narrow
    // the row to one account's own transactions (budget-4u4d item 3), each part
    // carrying the money it sends to next month (budget-xxpr).
    const breakdown: UncategorizedBreakdown = {
      count: ledger.uncatTxns,
      cash: cash.cashOverspend,
      credit: cards.creditOverspend,
      accounts: partsBySpend(ledger.cashOutByAccount, ledger.uncatCashTxns, ledger.cashOutByAccount),
      cards: partsBySpend(ledger.cardOut, ledger.uncatCardTxns, cards.swept),
      sweep: cash.nextSweep + cards.nextSweep,
    };
    uncatFunding = cards.swept;

    // Each policy's rta is applied, so switching either one needs no loop edit.
    rta += ledger.rtaCash + cash.rta + cards.rta - assignedTotal + released;
    result = { month: m, readyToAssign: rta, categories, payments, uncategorized, orphaned, uncategorizedBreakdown: breakdown };
    rta -= nextSweep;
  }

  // R3: assignments dated after the viewed month already lower its RTA.
  const later = [...budget.categories, ...deleted].flatMap((c) => Object.entries(c.assigned));
  result.readyToAssign -= later.reduce((sum, [m, cents]) => (Number(m) > month ? sum + cents : sum), 0);
  return { ...result, month };
}

// ---------------------------------------------------------------------------
// Unified per-category figures, cached accessor
// ---------------------------------------------------------------------------

export type FigureKind = "spending" | "payment";

/** What every screen shows for one category in one month, spending or payment alike. */
export interface CategoryFigures {
  kind: FigureKind;
  assigned: Cents;
  activity: Cents;
  available: Cents;
}

export interface FigureTotals {
  assigned: Cents;
  activity: Cents;
  available: Cents;
}

/** The automatic rows the plan renders by pseudo id, when the month produced one. */
function automaticRow(bm: BudgetMonth, id: string): CategoryMonth | undefined {
  if (id === UNCATEGORIZED_ID) return bm.uncategorized;
  if (id === DELETED_CATEGORIES_ID) return bm.orphaned;
  return undefined;
}

/**
 * Assigned / Activity / Available of one category from the engine's month. A
 * payment category's activity is what moved in minus what was paid
 * (`funded + fromUncategorized - payments`), so the row adds up with what came
 * from last month's uncategorized card debt; its Available is
 * `PaymentMonth.available`. An unknown id is all zeros, as a spending category.
 */
export function categoryFigures(bm: BudgetMonth, categoryId: string): CategoryFigures {
  const payment = bm.payments[categoryId];
  if (payment) {
    return {
      kind: "payment",
      assigned: payment.assigned,
      activity: payment.funded + payment.fromUncategorized - payment.payments,
      available: payment.available,
    };
  }
  const c = automaticRow(bm, categoryId) ?? bm.categories[categoryId];
  return {
    kind: "spending",
    assigned: c?.assigned ?? 0,
    activity: c?.activity ?? 0,
    available: c?.available ?? 0,
  };
}

/** Sum of the unified figures over some categories (group, bundle, month roll-ups). */
export function sumFigures(bm: BudgetMonth, categoryIds: Iterable<string>): FigureTotals {
  const total: FigureTotals = { assigned: 0, activity: 0, available: 0 };
  for (const id of categoryIds) {
    const f = categoryFigures(bm, id);
    total.assigned += f.assigned;
    total.activity += f.activity;
    total.available += f.available;
  }
  return total;
}

const monthCache = new WeakMap<Budget, Map<MonthKey, BudgetMonth>>();

/**
 * `computeBudgetMonth` computed once per (budget, month). Budgets are
 * immutable snapshots from the store, so the budget object is the cache key
 * and a new snapshot starts empty.
 */
export function budgetMonth(budget: Budget, month: MonthKey): BudgetMonth {
  let months = monthCache.get(budget);
  if (!months) monthCache.set(budget, (months = new Map()));
  let bm = months.get(month);
  if (!bm) months.set(month, (bm = computeBudgetMonth(budget, month)));
  return bm;
}
