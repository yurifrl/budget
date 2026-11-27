import { describe, expect, test } from 'bun:test';

import { budgetMonth } from './zeroSum';
import {
  ACCOUNT_ALL,
  ACCOUNT_NONE,
  accountChips,
  accountMenuOptions,
  accountName,
  accountOwners,
  categoryAccountId,
  categoryAccountTag,
  categoryInAccount,
  groupAccountTag,
  hasUnlabelledRows,
  moneyRowInAccount,
} from './accountFilter';
import { payId, scenario } from './__fixtures__/zeroSum.fixtures';
import type { Budget, Category } from './types';

const JUN = 202606;

const cat = (b: Budget, id: string): Category => {
  const found = b.categories.find((c) => c.id === id);
  if (!found) throw new Error(`no category ${id}`);
  return found;
};

/** Label a category, its group, or both, then rebuild the lookups. */
function labelled(mutate: (b: Budget) => void): Budget {
  const b = scenario({
    cash: ['Itau', 'Carteira'],
    cards: ['Visa'],
    categories: ['Casa', 'Mercado', 'Lazer'],
    offBudget: ['Invest'],
  })
    .startingBalance('Itau', 100_000, '2026-06-01')
    .startingBalance('Carteira', 20_000, '2026-06-01')
    .startingBalance('Visa', -30_000, '2026-06-01')
    .inflow('Itau', 'Casa', 50_000, '2026-06-05')
    .spend('Itau', 'Mercado', 12_000, '2026-06-06')
    .assign('Casa', JUN, 40_000)
    .assign('Mercado', JUN, 10_000)
    .build();
  mutate(b);
  return b;
}

describe('which account a row is filed under', () => {
  const base = labelled((b) => {
    b.groups[0]!.accountId = 'Itau';
  });

  test("a category's own label wins over its group's", () => {
    const owners = accountOwners(base);
    const mercado = cat(base, 'Mercado');
    expect(categoryAccountId(mercado, owners)).toBe('Itau');
    mercado.accountId = 'Carteira';
    expect(categoryAccountId(mercado, accountOwners(base))).toBe('Carteira');
  });

  test('a category without its own label inherits the group label (one level)', () => {
    const owners = accountOwners(base);
    expect(categoryAccountId(cat(base, 'Casa'), owners)).toBe('Itau');
    base.groups[0]!.accountId = null;
    expect(categoryAccountId(cat(base, 'Casa'), accountOwners(base))).toBeNull();
  });

  test('an unlabelled card payment category is filed under the card it pays', () => {
    const owners = accountOwners(base);
    expect(categoryAccountId(cat(base, payId('Visa')), owners)).toBe('Visa');
  });

  test('an explicit label beats the card link', () => {
    const b = labelled((x) => {
      cat(x, payId('Visa')).accountId = 'Itau';
    });
    expect(categoryAccountId(cat(b, payId('Visa')), accountOwners(b))).toBe('Itau');
  });
});

describe('the account selection', () => {
  const b = labelled((x) => {
    cat(x, 'Casa').accountId = 'Itau';
    cat(x, 'Mercado').accountId = 'Carteira';
  });
  const owners = accountOwners(b);

  test('ACCOUNT_ALL draws every category and money row', () => {
    for (const c of b.categories) expect(categoryInAccount(ACCOUNT_ALL, c, owners)).toBe(true);
    expect(moneyRowInAccount(ACCOUNT_ALL, budgetMonth(b, JUN), 'anything')).toBe(true);
  });

  test('an account id draws its labelled categories only', () => {
    expect(categoryInAccount('Itau', cat(b, 'Casa'), owners)).toBe(true);
    expect(categoryInAccount('Itau', cat(b, 'Mercado'), owners)).toBe(false);
    // Lazer has no label and pays no card: no account.
    expect(categoryInAccount('Itau', cat(b, 'Lazer'), owners)).toBe(false);
  });

  test('ACCOUNT_NONE draws exactly the unlabelled categories', () => {
    const unlabelled = b.categories.filter((c) => categoryInAccount(ACCOUNT_NONE, c, owners));
    expect(unlabelled.map((c) => c.id)).toEqual(['Lazer']);
  });

  test("a card's money row belongs to the card, the automatic rows to no account", () => {
    // A card whose payment category is gone keeps its envelope under `card:<id>` (P8).
    const orphanCard = labelled((x) => {
      x.categories = x.categories.filter((c) => c.id !== payId('Visa'));
      x.groups = x.groups.filter((g) => g.id !== 'g-pay');
    });
    const bm = budgetMonth(orphanCard, JUN);
    expect(moneyRowInAccount('Visa', bm, 'card:Visa')).toBe(true);
    expect(moneyRowInAccount('Itau', bm, 'card:Visa')).toBe(false);
    expect(moneyRowInAccount(ACCOUNT_NONE, bm, 'uncategorized')).toBe(true);
    expect(moneyRowInAccount(ACCOUNT_NONE, bm, 'deleted-categories')).toBe(true);
    expect(moneyRowInAccount('Itau', bm, 'uncategorized')).toBe(false);
  });

  test('the chip row offers open on-budget accounts, and No account when needed', () => {
    expect(accountChips(b).map((a) => a.id)).toEqual(['Itau', 'Carteira', 'Visa']);
    expect(hasUnlabelledRows(b, owners)).toBe(true);
    const allLabelled = labelled((x) => {
      for (const c of x.categories) c.accountId = 'Itau';
    });
    expect(hasUnlabelledRows(allLabelled, accountOwners(allLabelled))).toBe(false);
  });

  test("a row's menu keeps a closed account's label reachable", () => {
    const closed = labelled((x) => {
      x.accounts.find((a) => a.id === 'Itau')!.group = 'CLOSED';
    });
    expect(accountChips(closed).map((a) => a.id)).toEqual(['Carteira', 'Visa']);
    expect(accountMenuOptions(closed, 'Itau').map((a) => a.id)).toEqual(['Itau', 'Carteira', 'Visa']);
    expect(accountMenuOptions(closed, null).map((a) => a.id)).toEqual(['Carteira', 'Visa']);
    expect(accountName(closed, 'Itau')).toBe('Itau');
    expect(accountName(closed, null)).toBeNull();
  });
});

describe('the account tag a row shows', () => {
  const b = labelled((x) => {
    x.groups[0]!.accountId = 'Itau';
    cat(x, 'Mercado').accountId = 'Carteira';
  });
  const owners = accountOwners(b);

  test("an own label is a tag of its own, an inherited one says so", () => {
    const own = categoryAccountTag(ACCOUNT_ALL, b, owners, cat(b, 'Mercado'));
    expect(own).toEqual({ account: b.accounts.find((a) => a.id === 'Carteira')!, inherited: false });
    const inherited = categoryAccountTag(ACCOUNT_ALL, b, owners, cat(b, 'Casa'));
    expect(inherited?.account.id).toBe('Itau');
    expect(inherited?.inherited).toBe(true);
  });

  test('no tag when it would repeat the page: unlabelled, or already filtered to that account', () => {
    const plain = labelled((x) => {
      cat(x, 'Mercado').accountId = 'Carteira';
    });
    expect(categoryAccountTag(ACCOUNT_ALL, plain, accountOwners(plain), cat(plain, 'Lazer'))).toBeNull();
    expect(categoryAccountTag('Itau', b, owners, cat(b, 'Casa'))).toBeNull();
    expect(categoryAccountTag('Itau', b, owners, cat(b, 'Mercado'))?.account.id).toBe('Carteira');
  });

  test("a card-labelled payment category gets no tag (the row's name is the card's)", () => {
    expect(categoryAccountTag(ACCOUNT_ALL, b, owners, cat(b, payId('Visa')))).toBeNull();
  });

  test('a group header tags its own label, and never under its own filter', () => {
    expect(groupAccountTag(ACCOUNT_ALL, b, b.groups[0]!)?.account.id).toBe('Itau');
    expect(groupAccountTag('Itau', b, b.groups[0]!)).toBeNull();
    expect(groupAccountTag(ACCOUNT_ALL, b, b.groups.find((g) => g.id === 'g-pay')!)).toBeNull();
  });
});

