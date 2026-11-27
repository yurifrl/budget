import { describe, expect, test } from 'bun:test';

import { ACCOUNT_ALL, ACCOUNT_NONE, accountOwners } from './accountFilter';
import { accountView, balanceAtMonthEnd, categoriesInAccount } from './accountFigures';
import { PERSON_ALL } from './people';
import { planMoneyRows, planTotals } from './planSections';
import { budgetMonth, categoryFigures, UNCATEGORIZED_ID } from './zeroSum';
import { payId, scenario } from './__fixtures__/zeroSum.fixtures';
import type { Budget } from './types';

const JUN = 202606;
const JUL = 202607;

/**
 * Itau holds 1.380,00 at June's end; Casa and Mercado are filed under it, Lazer
 * is not, and a Visa card carries debt with its own payment envelope.
 */
function casaBudget(extra?: (b: Budget) => void): Budget {
  const b = scenario({
    cash: ['Itau', 'Carteira'],
    cards: ['Visa'],
    categories: ['Casa', 'Mercado', 'Lazer'],
  })
    .startingBalance('Itau', 100_000, '2026-06-01')
    .startingBalance('Carteira', 20_000, '2026-06-01')
    .startingBalance('Visa', -30_000, '2026-05-01')
    .inflow('Itau', 'Casa', 50_000, '2026-06-05')
    .spend('Itau', 'Mercado', 12_000, '2026-06-06')
    .spend('Visa', 'Lazer', 4_000, '2026-06-07')
    .assign('Casa', JUN, 40_000)
    .assign('Mercado', JUN, 10_000)
    .assign('Lazer', JUN, 5_000)
    .assign(payId('Visa'), JUN, 1_000)
    .build();
  b.categories.find((c) => c.id === 'Casa')!.accountId = 'Itau';
  b.categories.find((c) => c.id === 'Mercado')!.accountId = 'Itau';
  extra?.(b);
  return b;
}

/**
 * The page under a chip: the header's view, the money rows the grid has no
 * category for, and the month summary's totals. The header's In categories and
 * the page's Available column are now the same figure — the account's own
 * categories plus its Uncategorized row — so the tests compare them directly.
 */
function pageUnder(b: Budget, account: string) {
  const bm = budgetMonth(b, JUN);
  const view = accountView(b, bm, account, accountOwners(b));
  const rows = planMoneyRows(b, bm, account);
  const totals = planTotals(b, bm, PERSON_ALL, null, account);
  return { bm, view, rows, totals };
}

describe("a cash account's own view", () => {
  const b = casaBudget();
  const { bm, view } = pageUnder(b, 'Itau');

  test('Balance − In categories = Ready to assign, exactly', () => {
    expect(view.kind).toBe('cash');
    expect(view.balance).toBe(138_000);
    expect(view.ready).toBe(view.balance - view.inCategories);
    expect(view.ready).toBeGreaterThan(0);
  });

  test('In categories is the Available of the categories filed under the account, plus its Uncategorized row (none in this budget)', () => {
    const named = categoriesInAccount(b, 'Itau', accountOwners(b)).map((c) => c.id);
    expect(named).toEqual(['Casa', 'Mercado']);
    expect(view.inCategories).toBe(
      categoryFigures(bm, 'Casa').available + categoryFigures(bm, 'Mercado').available,
    );
    // Another placeholder's category, the unlabelled one and the card's payment
    // envelope are rows of other views, not this account's money.
    expect(named).not.toContain('Lazer');
    expect(named).not.toContain(payId('Visa'));
  });

  test("the page's Available column is the header's In categories for this chip", () => {
    const page = pageUnder(b, 'Itau');
    expect(page.rows).toEqual([]);
    expect(page.totals.available).toBe(page.view.inCategories);
  });

  test('uncategorized cash joins In categories, so Balance = Ready + In categories holds', () => {
    const loose = casaBudget((x) => {
      x.transactions.push({
        ...x.transactions[0]!,
        id: 'loose',
        payee: 'Padaria',
        categoryId: null,
        outflow: 3_000,
        inflow: 0,
        date: '2026-06-08',
        upcoming: false,
      });
      x.accounts.find((a) => a.id === 'Itau')!.clearedBalance -= 3_000;
    });
    const page = pageUnder(loose, 'Itau');
    const categories =
      categoryFigures(page.bm, 'Casa').available + categoryFigures(page.bm, 'Mercado').available;
    expect(page.view.balance).toBe(135_000);
    expect(page.view.uncategorized).toBe(3_000);
    expect(page.view.inCategories).toBe(categories - 3_000);
    expect(page.view.ready).toBe(page.view.balance - page.view.inCategories);
    expect(page.view.balance).toBe(page.view.ready + page.view.inCategories);
    // The same figure the page's Available column reads (planTotals under the chip).
    expect(page.view.inCategories).toBe(page.totals.available);
  });

  test('a category assigned beyond the cash makes the account Ready to assign negative', () => {
    const broke = casaBudget((x) => {
      x.categories.find((c) => c.id === 'Casa')!.assigned[JUN] = 200_000;
    });
    const v = accountView(broke, budgetMonth(broke, JUN), 'Itau', accountOwners(broke));
    expect(v.ready).toBe(v.balance - v.inCategories);
    expect(v.ready).toBeLessThan(0);
  });
});

describe("a card's view", () => {
  const b = casaBudget();
  const { bm, view } = pageUnder(b, 'Visa');

  test('debt, what the envelope set aside and what is still to fund come from the one engine month', () => {
    const envelope = bm.payments[payId('Visa')]!;
    expect(view.kind).toBe('card');
    expect(view.balance).toBe(-34_000);
    expect(view.debt).toBe(34_000);
    expect(view.setAside).toBe(envelope.available);
    expect(view.stillToFund).toBe(envelope.underfunded);
  });

  test("the card's payment category is what its chip's In categories reads", () => {
    const page = pageUnder(b, 'Visa');
    expect(page.view.inCategories).toBe(categoryFigures(bm, payId('Visa')).available);
    expect(page.totals.available).toBe(page.view.inCategories);
  });
});

describe('the No account chip and the budget-wide row', () => {
  const b = casaBudget();
  const bm = budgetMonth(b, JUN);

  test('No account holds the unlabelled categories and no balance of its own', () => {
    const view = accountView(b, bm, ACCOUNT_NONE, accountOwners(b));
    expect(view.kind).toBe('none');
    expect(view.inCategories).toBe(categoryFigures(bm, 'Lazer').available);
    expect(view.balance).toBe(0);
    expect(view.ready).toBe(0);
  });

  test('All accounts is the budget-wide Ready to assign, the number the page always showed', () => {
    const view = accountView(b, bm, ACCOUNT_ALL, accountOwners(b));
    expect(view.kind).toBe('budget');
    expect(view.balance).toBe(0);
    expect(view.ready).toBe(bm.readyToAssign);
    expect(view.budgetReady).toBe(bm.readyToAssign);
  });

  test('uncategorized spending is the account it left, never the No account chip', () => {
    const loose = casaBudget((x) => {
      x.transactions.push({
        ...x.transactions[0]!,
        id: 'loose',
        payee: 'Padaria',
        categoryId: null,
        outflow: 3_000,
        inflow: 0,
        date: '2026-06-08',
        upcoming: false,
      });
      x.accounts.find((a) => a.id === 'Itau')!.clearedBalance -= 3_000;
    });
    const itau = pageUnder(loose, 'Itau');
    const none = pageUnder(loose, ACCOUNT_NONE);
    // item 3 (budget-4u4d): under a chip the plan's first row is that account's
    // own uncategorized spending, and the header counts that row in In
    // categories, so Balance = Ready + In categories holds on the figures he
    // reads.
    expect(itau.rows.map((r) => r.id)).toEqual(['uncategorized']);
    expect(itau.rows[0]!.available).toBe(-3_000);
    expect(itau.view.inCategories).toBe(itau.totals.available);
    expect(itau.view.balance).toBe(itau.view.ready + itau.view.inCategories);
    // "No account" is unlabelled categories and deleted money only.
    expect(none.rows).toEqual([]);
    expect(none.view.inCategories).toBe(categoryFigures(budgetMonth(loose, JUN), 'Lazer').available);
  });
});

describe('the balance is the month-end balance', () => {
  test('a row dated after the month does not count yet', () => {
    const b = casaBudget((x) => {
      x.transactions.push({
        ...x.transactions[0]!,
        id: 'next-month',
        payee: 'Mercado',
        categoryId: 'Mercado',
        outflow: 5_000,
        inflow: 0,
        date: '2026-07-10',
        upcoming: false,
      });
      x.accounts.find((a) => a.id === 'Itau')!.clearedBalance -= 5_000;
    });
    const itau = b.accounts.find((a) => a.id === 'Itau')!;
    expect(balanceAtMonthEnd(b, itau, JUN)).toBe(138_000);
    expect(balanceAtMonthEnd(b, itau, JUL)).toBe(133_000);
    expect(accountView(b, budgetMonth(b, JUN), 'Itau', accountOwners(b)).balance).toBe(138_000);
  });

  test('an upcoming occurrence is never money in the account', () => {
    const b = casaBudget((x) => {
      x.transactions.push({
        ...x.transactions[0]!,
        id: 'upcoming',
        payee: 'Conta de luz',
        categoryId: 'Lazer',
        outflow: 9_000,
        inflow: 0,
        date: '2026-06-20',
        upcoming: true,
      });
    });
    const itau = b.accounts.find((a) => a.id === 'Itau')!;
    expect(balanceAtMonthEnd(b, itau, JUL)).toBe(138_000);
  });
});

/**
 * The rule the whole feature exists for, checked over generated budgets: on a
 * cash account's page, the header's Balance equals Ready to assign plus In
 * categories, and In categories is the page's own Available column — the
 * categories filed under the account plus its Uncategorized row, to the cent.
 */
describe("a cash account's page adds up to its balance, over generated budgets", () => {
  /** Deterministic 32-bit LCG, so a failure is reproducible from its seed. */
  const lcg = (seed: number) => {
    let s = seed >>> 0;
    return () => {
      s = (Math.imul(s, 1_664_525) + 1_013_904_223) >>> 0;
      return s / 0x1_0000_0000;
    };
  };

  const CASES = 24;
  const CASH = ['Itau', 'Carteira'] as const;
  const CATS = ['Casa', 'Mercado', 'Lazer'] as const;
  const LABELS = [...CASH, 'Visa', null] as const;

  for (let seed = 1; seed <= CASES; seed += 1) {
    test(`seed ${seed}`, () => {
      const rnd = lcg(seed);
      const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)]!;
      const money = (max: number) => Math.round(rnd() * max) * 100;

      const s = scenario({ cash: [...CASH], cards: ['Visa'], categories: [...CATS] });
      for (const account of CASH) s.startingBalance(account, money(200_000), '2026-06-01');
      s.startingBalance('Visa', -money(60_000), '2026-05-20');
      for (let i = 0; i < 6; i += 1) {
        // Spend and inflow land on either month, cash and card alike; a third of
        // the spending has no category, so the Uncategorized row is part of the
        // account's page and the header still has to add up.
        const account = pick([...CASH, ...CASH, 'Visa']);
        const date = pick(['2026-06-05', '2026-06-21', '2026-07-04', '2026-07-19']);
        if (rnd() < 0.25) s.inflow(account, pick([...CATS]), money(90_000), date);
        else s.spend(account, rnd() < 0.35 ? null : pick([...CATS]), money(40_000), date);
      }
      for (const category of CATS) {
        if (rnd() < 0.8) s.assign(category, JUN, money(60_000));
        if (rnd() < 0.5) s.assign(category, JUL, money(60_000));
      }
      s.assign(payId('Visa'), JUN, money(30_000));
      const b = s.build();

      for (const category of b.categories) {
        if (category.id === payId('Visa')) continue;
        category.accountId = pick(LABELS);
        // Hidden (archived) money still lives on the page: it must count too.
        category.hidden = rnd() < 0.2;
      }
      if (rnd() < 0.5) b.groups[0]!.accountId = pick(LABELS);

      for (const month of [JUN, JUL]) {
        const bm = budgetMonth(b, month);
        const owners = accountOwners(b);
        for (const account of CASH) {
          const view = accountView(b, bm, account, owners);
          const totals = planTotals(b, bm, PERSON_ALL, null, account);
          const rows = planMoneyRows(b, bm, account);
          const uncategorized = rows.find((r) => r.id === UNCATEGORIZED_ID);
          expect(view.kind).toBe('cash');
          // Balance = Ready to assign + In categories, on the header's own figures.
          expect(view.balance).toBe(view.ready + view.inCategories);
          expect(view.ready).toBe(view.balance - view.inCategories);
          // In categories is exactly the page's Available column for the chip.
          expect(view.inCategories).toBe(totals.available);
          // …and the row's own Available is the money the header counted in it.
          expect(view.uncategorized).toBe(uncategorized ? -uncategorized.available : 0);
        }
      }
    });
  }
});
