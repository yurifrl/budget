import { describe, expect, test } from 'bun:test';

import { recomputeActivity, targetFundingState } from '../domain/engine';
import { PERSON_ALL } from '@/domain/people';
import { buildPlanSections, planMoneyRows } from '@/domain/planSections';
import type { Category } from '../domain/types';
import { computeBudgetMonth, sumFigures } from '../domain/zeroSum';
import {
  assembleBudget,
  centsToMilli,
  mapCategoryTarget,
  milliToCents,
  monthKeyFromDate,
  monthKeyToDate,
  snakeSubTxn,
  snakeTxn,
  snakeTxnPatch,
  type BudgetSource,
  type TransactionInput,
} from './mapping';
import type { AccountRow, CategoryRow, TransactionRow } from './rows';

const txnRow = (over: Partial<TransactionRow>): TransactionRow => ({
  id: 't1',
  account_id: 'a1',
  date: '2026-06-01',
  amount: 0,
  payee_id: null,
  category_id: null,
  memo: null,
  cleared: 'cleared',
  approved: true,
  flag_color: null,
  flag_name: null,
  transfer_account_id: null,
  transfer_transaction_id: null,
  matched_transaction_id: null,
  import_id: null,
  import_payee_name: null,
  import_payee_name_original: null,
  debt_transaction_type: null,
  repeat: 'never',
  upcoming: false,
  deleted: false,
  repeat_rule_id: null,
  occurrence_date: null,
  ...over,
});

const catRow = (over: Partial<CategoryRow>): CategoryRow => ({
  id: 'c1',
  group_id: 'g1',
  name: 'Cat',
  sort_order: 0,
  note: null,
  hidden: false,
  internal: false,
  deleted: false,
  goal_type: null,
  goal_needs_whole_amount: null,
  goal_day: null,
  goal_cadence: null,
  goal_cadence_frequency: null,
  goal_creation_month: null,
  goal_target: null,
  goal_target_date: null,
  goal_snoozed_at: null,
  user_id: null,
  ...over,
  // Required-nullable on the wire (like user_id): Partial<Row> spread would
  // otherwise widen it to `undefined`.
  account_id: over.account_id ?? null,
});

const acctRow = (over: Partial<AccountRow>): AccountRow => {
  const cleared_balance = over.cleared_balance ?? 0;
  const uncleared_balance = over.uncleared_balance ?? 0;
  return {
    id: 'a1',
    name: 'Acct',
    type: 'checking',
    account_group: 'CASH',
    on_budget: true,
    closed: false,
    note: null,
    cleared_balance,
    uncleared_balance,
    // The bank's figure follows the app's unless a test says otherwise.
    settled_balance: cleared_balance + uncleared_balance,
    transfer_payee_id: null,
    direct_import_linked: false,
    direct_import_in_error: false,
    connection_id: null,
    external_account_id: null,
    institution: null,
    user_id: null,
    last_reconciled_at: null,
    debt_interest_rates: null,
    debt_minimum_payments: null,
    debt_escrow_amounts: null,
    sort_order: 0,
    deleted: false,
    ...over,
  };
};

describe('money / month conversions', () => {
  test('cents <-> milliunits round-trips at cent precision', () => {
    expect(centsToMilli(13145)).toBe(131450);
    expect(milliToCents(131450)).toBe(13145);
    expect(milliToCents(-4453690)).toBe(-445369);
  });

  test('month key <-> first-of-month date', () => {
    expect(monthKeyToDate(202606)).toBe('2026-06-01');
    expect(monthKeyFromDate('2026-06-01')).toBe(202606);
    expect(monthKeyFromDate('2026-06-13')).toBe(202606);
  });
});

describe('mapCategoryTarget', () => {
  test('no target when goal_type or goal_target is null', () => {
    expect(mapCategoryTarget(catRow({}))).toBeUndefined();
    expect(mapCategoryTarget(catRow({ goal_type: 'NEED' }))).toBeUndefined();
  });

  test('NEED monthly (cadence 1) -> monthly; weekly (cadence 2) -> weekly', () => {
    expect(
      mapCategoryTarget(catRow({ goal_type: 'NEED', goal_target: 10000, goal_cadence: 1 })),
    ).toEqual({ categoryId: 'c1', kind: 'monthly', amountCents: 1000, config: {} });
    expect(
      mapCategoryTarget(catRow({ goal_type: 'NEED', goal_target: 10000, goal_cadence: 2 })),
    ).toEqual({ categoryId: 'c1', kind: 'weekly', amountCents: 1000, config: {} });
  });

  test('yearly NEED (cadence 13) -> yearly; TBD -> custom by-date', () => {
    expect(
      mapCategoryTarget(
        catRow({ goal_type: 'NEED', goal_target: 800000, goal_cadence: 13, goal_target_date: '2026-12-01' }),
      ),
    ).toEqual({ categoryId: 'c1', kind: 'yearly', amountCents: 80000, config: {} });
    expect(
      mapCategoryTarget(
        catRow({ goal_type: 'TBD', goal_target: 800000, goal_target_date: '2026-06-30' }),
      ),
    ).toEqual({ categoryId: 'c1', kind: 'custom', amountCents: 80000, config: { byDate: '2026-06-30' } });
  });
});

/** The Casa seed: DB rows mirroring the seed rows. */
function casaSource(): BudgetSource {
  return {
    budget: { id: 'b-casa', name: 'Casa' },
    currentMonth: 202606,
    groups: [
      { id: 'g-mes', name: 'Mes', sort_order: 0, is_credit_card_payments: false, hidden: false, internal: false, deleted: false, account_id: null },
      { id: 'g-cc', name: 'Credit Card Payments', sort_order: 1, is_credit_card_payments: true, hidden: false, internal: true, deleted: false, account_id: null },
    ],
    categories: [
      catRow({ id: 'c-academia', group_id: 'g-mes', name: 'Academia', goal_type: 'NEED', goal_target: 120000, goal_cadence: 1 }),
      catRow({ id: 'c-comer-fora', group_id: 'g-mes', name: 'Comer Fora', sort_order: 1 }),
      catRow({ id: 'c-nubank', group_id: 'g-cc', name: 'Nubank Cartão' }),
    ],
    accounts: [
      acctRow({ id: 'a-itau', name: 'Itau', cleared_balance: 14996890, uncleared_balance: 55000 }),
      acctRow({ id: 'a-nubank', name: 'Nubank', type: 'creditCard', account_group: 'CREDIT', cleared_balance: -4453690 }),
    ],
    payees: [
      { id: 'p-smartfit', name: 'Smart Fit', transfer_account_id: null, deleted: false },
      { id: 'p-madero', name: 'Madero', transfer_account_id: null, deleted: false },
    ],
    transactions: [
      {
        id: 't1', account_id: 'a-itau', date: '2026-06-03', amount: -120000, payee_id: 'p-smartfit', category_id: 'c-academia',
        memo: null, cleared: 'cleared', approved: true, flag_color: null, flag_name: null, transfer_account_id: null,
        transfer_transaction_id: null, matched_transaction_id: null, import_id: null, import_payee_name: null,
        import_payee_name_original: null, debt_transaction_type: null, repeat: 'monthly', upcoming: false, deleted: false,
        repeat_rule_id: null, occurrence_date: null,
      },
      {
        id: 't2', account_id: 'a-nubank', date: '2026-06-11', amount: -90000, payee_id: 'p-madero', category_id: 'c-comer-fora',
        memo: null, cleared: 'cleared', approved: true, flag_color: null, flag_name: null, transfer_account_id: null,
        transfer_transaction_id: null, matched_transaction_id: null, import_id: null, import_payee_name: null,
        import_payee_name_original: null, debt_transaction_type: null, repeat: 'never', upcoming: false, deleted: false,
        repeat_rule_id: null, occurrence_date: null,
      },
    ],
    assignments: [
      { month: '2026-06-01', category_id: 'c-academia', budgeted: 120000 },
      { month: '2026-06-01', category_id: 'c-comer-fora', budgeted: 50000 },
    ],
    monthNotes: [{ month: '2026-06-01', note: 'nota' }],
  };
}

describe('assembleBudget', () => {
  const budget = assembleBudget(casaSource());
  const byId = new Map(budget.categories.map((c) => [c.id, c]));

  test('groups own their categories; flags map through', () => {
    expect(budget.groups[0].categoryIds).toEqual(['c-academia', 'c-comer-fora']);
    expect(budget.groups[1].isCreditCardPayments).toBe(true);
  });

  test('bundles and bundle_id map through (default [])', () => {
    expect(budget.bundles).toEqual([]);
    expect(byId.get('c-academia')?.bundleId).toBeUndefined();
    const src = casaSource();
    src.bundles = [{ id: 'b-1', group_id: src.groups[0].id, name: 'Fitness' }];
    src.categories = src.categories.map((c) => (c.id === 'c-academia' ? { ...c, bundle_id: 'b-1' } : c));
    const mapped = assembleBudget(src);
    expect(mapped.bundles).toEqual([{ id: 'b-1', groupId: src.groups[0].id, name: 'Fitness' }]);
    expect(mapped.categories.find((c) => c.id === 'c-academia')?.bundleId).toBe('b-1');
  });

  test('account user_id maps to userId (null = Shared)', () => {
    const src = casaSource();
    src.accounts = [
      acctRow({ id: 'a-itau', user_id: 'u-ana' }),
      acctRow({ id: 'a-nubank', type: 'creditCard', account_group: 'CREDIT' }),
    ];
    const accts = assembleBudget(src).accounts;
    expect(accts.find((a) => a.id === 'a-itau')!.userId).toBe('u-ana');
    expect(accts.find((a) => a.id === 'a-nubank')!.userId).toBeNull();
  });

  test('the bank figure is carried only when it differs from cleared + uncleared', () => {
    const src = casaSource();
    src.accounts = [
      // The bank agrees with the app: nothing to show.
      acctRow({ id: 'a-agrees', cleared_balance: 1000, uncleared_balance: -200 }),
      // The bank counts a pending installment the app still holds as uncleared.
      acctRow({ id: 'a-card', type: 'creditCard', account_group: 'CREDIT', cleared_balance: 1000, uncleared_balance: -200, settled_balance: 500 }),
      // Sub-cent milliunits: equal only after rounding to cents, so the
      // comparison has to happen before the conversion.
      acctRow({ id: 'a-rounding', cleared_balance: 3, uncleared_balance: 2 }),
    ];
    const accts = new Map(assembleBudget(src).accounts.map((a) => [a.id, a]));
    expect(accts.get('a-agrees')!.settledBalance).toBeUndefined();
    expect(accts.get('a-card')!.settledBalance).toBe(milliToCents(500));
    expect(accts.get('a-rounding')!.settledBalance).toBeUndefined();
  });

  test('the plan account label maps through: categories.account_id and category_groups.account_id', () => {
    const src = casaSource();
    src.groups = src.groups.map((g) => (g.id === 'g-mes' ? { ...g, account_id: 'a-itau' } : g));
    src.categories = src.categories.map((c) => (c.id === 'c-comer-fora' ? { ...c, account_id: 'a-nubank' } : c));
    const mapped = assembleBudget(src);
    expect(mapped.groups.find((g) => g.id === 'g-mes')!.accountId).toBe('a-itau');
    expect(mapped.groups.find((g) => g.id === 'g-cc')!.accountId).toBeNull();
    expect(mapped.categories.find((c) => c.id === 'c-comer-fora')!.accountId).toBe('a-nubank');
    expect(mapped.categories.find((c) => c.id === 'c-academia')!.accountId).toBeNull();
  });

  test('a plain transaction has no splits (an empty array would hide it from the engine)', () => {
    expect(budget.transactions.every((t) => t.splits === undefined)).toBe(true);
    expect(computeBudgetMonth(budget, 202606).categories['c-academia'].activity).toBe(-12000);
  });

  test('payee_id resolves to name; signed amount splits into outflow/inflow (cents)', () => {
    const t1 = budget.transactions.find((t) => t.id === 't1')!;
    expect(t1.payee).toBe('Smart Fit');
    expect(t1.outflow).toBe(12000);
    expect(t1.inflow).toBe(0);
  });

  test('API timestamps normalize to the YYYY-MM-DD domain date contract', () => {
    const src = casaSource();
    // The API serializes the DATE column through a JS Date (server TZ -03:00).
    src.transactions = src.transactions.map((t) => ({ ...t, date: `${t.date}T03:00:00.000Z` }));
    const dates = assembleBudget(src).transactions.map((t) => t.date);
    expect(dates).toEqual(['2026-06-03', '2026-06-11']);
  });

  test('activity is derived from transactions, not stored rows', () => {
    // The display cache on Category (never read by the engine) and the engine's own figure agree.
    expect(byId.get('c-academia')!.activity[202606]).toBe(-12000);
    expect(byId.get('c-comer-fora')!.activity[202606]).toBe(-9000);
    const bm = computeBudgetMonth(budget, 202606);
    expect(bm.categories['c-academia'].activity).toBe(-12000);
    expect(bm.categories['c-comer-fora'].activity).toBe(-9000);
  });

  test('months cover assignments + transactions + the focused month', () => {
    expect(budget.months).toEqual([202606]);
    expect(budget.monthNotes![202606]).toBe('nota');
  });

  test('engine derivations work over the assembled aggregate', () => {
    // The ledger holds no opening money (no Starting Balance row, L1), so RTA is
    // just the assignments: -(12000 academia + 5000 comer fora) = -17000. Comer
    // Fora (assigned 5000) spent 9000 on the CARD: available -4000, all of it
    // credit overspending, so the pill is the credit state, not red (S5).
    const bm = computeBudgetMonth(budget, 202606);
    expect(bm.readyToAssign).toBe(-17000);
    expect(bm.categories['c-comer-fora']).toMatchObject({ available: -4000, cashOverspend: 0, creditOverspend: 4000 });
    expect(targetFundingState(byId.get('c-comer-fora') as Category, bm).state).toBe('credit');
    // "Nubank Cartão" is the only card's payment category (resolved although the names differ):
    // funded 5000 (9000 - 4000 credit), no payments, debt 9000 (the ledger), underfunded 4000.
    expect(bm.payments['c-nubank']).toMatchObject({
      accountId: 'a-nubank',
      funded: 5000,
      payments: 0,
      available: 5000,
      debt: 9000,
      underfunded: 4000,
    });
  });
});

describe('transfer links (spec T1)', () => {
  const transferTxn = (over: Record<string, unknown>) => ({
    ...casaSource().transactions[0],
    category_id: null,
    ...over,
  });
  const map = (rows: Record<string, unknown>[], payees = casaSource().payees) => {
    const src = casaSource();
    src.payees = payees;
    src.transactions = rows as unknown as BudgetSource['transactions'];
    return assembleBudget(src).transactions;
  };

  test('transfer_account_id from the wire row becomes transferAccountId', () => {
    const [t] = map([transferTxn({ id: 'x1', payee_id: null, payee_name: 'Whatever', transfer_account_id: 'a-nubank' })]);
    expect(t.transferAccountId).toBe('a-nubank');
  });

  test('transfer matcher fields map to the domain (budget-mit6)', () => {
    const [t, u] = map([
      transferTxn({ id: 'm1', transfer_account_id: null, transfer_suggestion: { confidence: 'one_side', candidate_count: 0, counterpart_id: null }, transfer_pending: 'waiting' }),
      transferTxn({ id: 'm2', transfer_account_id: 'a-nubank', transfer_link_method: 'rule' }),
    ]);
    expect(t.transferSuggestion).toEqual({ confidence: 'oneSide', candidateCount: 0, counterpartId: null });
    expect(t.transferPending).toBe('waiting');
    expect(u.transferLinkMethod).toBe('rule');
    expect(u.transferSuggestion).toBeUndefined();
  });

  test('a pointer-less row whose payee is a linked transfer payee resolves by the payee NAME, exactly as main did (never by the payee link)', () => {
    const payees = [
      { id: 'tp-dup1', name: 'Transfer : Itau', transfer_account_id: 'a-itau', deleted: false },
      { id: 'tp-own', name: 'Transfer : Nubank', transfer_account_id: 'a-nubank', deleted: false },
      { id: 'tp-stale', name: 'Transfer : Old Name', transfer_account_id: 'a-itau', deleted: false },
    ];
    // Own account's payee (main: ignored the own account): not a transfer.
    const [own] = map([transferTxn({ id: 'b2a', account_id: 'a-nubank', payee_id: 'tp-own', payee_name: 'Transfer : Nubank', transfer_account_id: null })], payees);
    expect(own.transferAccountId).toBeNull();
    // A payee whose name names no account (stale): main had no answer, neither do we.
    const [stale] = map([transferTxn({ id: 'b2b', payee_id: 'tp-stale', payee_name: 'Transfer : Old Name', transfer_account_id: null })], payees);
    expect(stale.transferAccountId).toBeNull();
    // A name that names exactly one other account: a transfer to it, as before.
    const [named] = map([transferTxn({ id: 'b2c', account_id: 'a-nubank', payee_id: 'tp-dup1', payee_name: 'Transfer : Itau', transfer_account_id: null })], payees);
    expect(named.transferAccountId).toBe('a-itau');
  });

  test('legacy fallback: a row with no pointer and no transfer payee whose payee text names one account is a transfer to it (as the client always treated it)', () => {
    const [byName] = map([transferTxn({ id: 'x3', account_id: 'a-nubank', payee_id: null, payee_name: 'Transfer : itau', transfer_account_id: null })]);
    expect(byName.transferAccountId).toBe('a-itau'); // case-insensitive, whitespace-tolerant
    // An ordinary (not linked) payee that happens to be named like a transfer payee behaves the same.
    const [ordinaryNamed] = map([transferTxn({ id: 'x3b', payee_id: 'p-tr', transfer_account_id: null })], [
      { id: 'p-tr', name: 'Transfer : Nubank', transfer_account_id: null, deleted: false },
    ]);
    expect(ordinaryNamed.transferAccountId).toBe('a-nubank');
  });

  test('the old "outside the budget" mark is dropped: the row maps as an ordinary one', () => {
    // An older server could still send it; the contract no longer lists it.
    const [t] = map([transferTxn({ id: 'o1', transfer_account_id: null, transfer_pending: 'outside' })]);
    expect(t.transferPending).toBeUndefined();
  });

  test('an old "outside" row changes no figure: Ready to Assign, balances and activity match the same row without it (budget-dt00)', () => {
    const budgetWith = (pending: string | null) => {
      const src = casaSource();
      src.transactions = [
        ...src.transactions,
        { ...src.transactions[0], id: 'o-out', amount: -33000, category_id: null, payee_id: null, payee_name: 'Pix', date: '2026-06-15', transfer_pending: pending },
        { ...src.transactions[0], id: 'o-in', amount: 21000, category_id: null, payee_id: null, payee_name: 'Pix', date: '2026-06-16', transfer_pending: pending },
      ] as unknown as BudgetSource['transactions'];
      return assembleBudget(src);
    };
    const marked = budgetWith('outside');
    const plain = budgetWith(null);
    expect(marked.accounts).toEqual(plain.accounts);
    for (const month of [202606, 202607]) {
      const a = computeBudgetMonth(marked, month);
      const b = computeBudgetMonth(plain, month);
      expect(a).toEqual(b);
      expect(a.readyToAssign).toBe(b.readyToAssign);
    }
    // The row really reaches the figures: the outflow moves Ready to Assign.
    const without = assembleBudget(casaSource());
    expect(computeBudgetMonth(plain, 202606).readyToAssign).not.toBe(computeBudgetMonth(without, 202606).readyToAssign);
    // Hand-computed, in cents. Casa alone: no uncategorized row, 120.00 + 50.00
    // assigned in June -> RTA -17000 (June and July). The two marked rows are
    // uncategorized cash rows on Itau, so they reach the figures: the inflow
    // raises Ready to Assign in its own month (+2100), and the outflow is
    // Uncategorized spending charged at the rollover (the "charged next month"
    // policy), so June is -17000 + 2100 = -14900 and July adds the outflow,
    // -17000 + 2100 - 3300 = -18200. Treating the mark as "waiting" or
    // "transfer" (excluded) would give -17000 in both months; counting either
    // row twice or by sign only would not give these figures either.
    expect(computeBudgetMonth(without, 202606).readyToAssign).toBe(-17000);
    expect(computeBudgetMonth(marked, 202606).readyToAssign).toBe(-14900);
    expect(computeBudgetMonth(marked, 202607).readyToAssign).toBe(-18200);
  });

  test('the fallback never overrides a pointer', () => {
    const [pointer] = map([transferTxn({ id: 'x3c', account_id: 'a-itau', payee_name: 'Transfer : Nubank', transfer_account_id: 'a-itau-other' })]);
    expect(pointer.transferAccountId).toBe('a-itau-other');
  });

  test('the wire column wins over the payee convention', () => {
    const [t] = map([transferTxn({ id: 'x4', payee_name: 'Transfer : Itau', account_id: 'a-itau', transfer_account_id: 'a-nubank' })]);
    expect(t.transferAccountId).toBe('a-nubank');
  });

  test('ordinary payees are not transfers (null)', () => {
    const rows = map([
      transferTxn({ id: 'y1', payee_id: 'p-smartfit', transfer_account_id: null }),
      transferTxn({ id: 'y2', payee_id: null, payee_name: 'Transfer : Nowhere', transfer_account_id: null }),
    ]);
    expect(rows.map((t) => t.transferAccountId)).toEqual([null, null]);
  });

  test('a card payment made with the transfer payees is the same for the engine as with pointers (T3, P2)', () => {
    const src = casaSource();
    src.payees = [
      ...src.payees,
      { id: 'tp-nubank', name: 'Transfer : Nubank', transfer_account_id: 'a-nubank', deleted: false },
      { id: 'tp-itau', name: 'Transfer : Itau', transfer_account_id: 'a-itau', deleted: false },
    ] as BudgetSource['payees'];
    const legs = (pointers: boolean) =>
      [
        transferTxn({ id: 'p1', account_id: 'a-itau', amount: -50000, payee_id: 'tp-nubank', transfer_account_id: pointers ? 'a-nubank' : null, date: '2026-06-10' }),
        transferTxn({ id: 'p2', account_id: 'a-nubank', amount: 50000, payee_id: 'tp-itau', transfer_account_id: pointers ? 'a-itau' : null, date: '2026-06-10' }),
      ] as unknown as BudgetSource['transactions'];
    for (const pointers of [true, false]) {
      src.transactions = legs(pointers);
      const bm = computeBudgetMonth(assembleBudget(src), 202606);
      // Paid 5000 to the card; no budget effect on Ready to Assign (T3), payment Available -5000 (P2).
      expect(bm.payments['c-nubank']).toMatchObject({ payments: 5000, available: -5000, debt: 0 });
      expect(bm.readyToAssign).toBe(-17000);
    }
  });
});

describe('snakeTxn / snakeTxnPatch (POST/PATCH wire mapping)', () => {
  const fullInput: TransactionInput = {
    accountId: 'acc-1',
    date: '2026-06-11',
    payee: 'Casa',
    categoryId: 'c1',
    memo: 'coffee',
    outflowCents: 1200,
    inflowCents: 0,
    cleared: 'uncleared',
    approved: false,
    flag: null,
    repeat: 'never',
  };

  test('a picked payee goes by id (POST carries the name too, PATCH the id alone); typed text goes as text', () => {
    expect(snakeTxn({ ...fullInput, payee: 'Transfer : Nubank', payeeId: 'tp1' })).toMatchObject({ payee: 'Transfer : Nubank', payee_id: 'tp1' });
    expect('payee_id' in snakeTxn(fullInput)).toBe(false);
    expect(snakeTxnPatch({ payeeId: 'tp1' })).toEqual({ payee_id: 'tp1' });
    expect(snakeTxnPatch({ payee: 'New shop' })).toEqual({ payee: 'New shop' });
    expect(snakeTxnPatch({ memo: 'only a memo' })).toEqual({ memo: 'only a memo' });
  });

  test('snakeTxn maps the full POST body with server-side defaults', () => {
    expect(snakeTxn(fullInput)).toEqual({
      account_id: 'acc-1',
      date: '2026-06-11',
      payee: 'Casa',
      category_id: 'c1',
      memo: 'coffee',
      outflow: 12000,
      inflow: 0,
      cleared: 'uncleared',
      approved: false,
      flag: null,
      repeat: 'never',
    });
  });

  test('snakeTxnPatch sends ONLY the edited keys — partial patch must not wipe untouched fields', () => {
    // The regression: editing just the memo used to route through snakeTxn,
    // which defaults payee to '' (clearing payee_id), amounts to 0 and flag to
    // null. The server PATCH treats every present key as explicit intent.
    expect(snakeTxnPatch({ memo: 'new memo' })).toEqual({ memo: 'new memo' });
  });

  test('snakeTxnPatch with an empty patch sends an empty body', () => {
    expect(snakeTxnPatch({})).toEqual({});
  });

  test('snakeTxnPatch keeps explicit clearing intent (empty payee, null flag)', () => {
    expect(snakeTxnPatch({ payee: '', flag: null })).toEqual({ payee: '', flag: null });
  });

  test('snakeTxnPatch renames camelCase keys to the snake_case server columns', () => {
    expect(
      snakeTxnPatch({
        accountId: 'acc-2',
        categoryId: null,
        outflowCents: 500,
        inflowCents: 700,
      }),
    ).toEqual({
      account_id: 'acc-2',
      category_id: null,
      outflow: 5000,
      inflow: 7000,
    });
  });

  test('snakeSubTxn maps one-way cents legs to the milliunit wire (syscd-app-rlt)', () => {
    expect(snakeSubTxn({ categoryId: 'c1', memo: 'leg', outflowCents: 2000, inflowCents: 0 })).toEqual({
      category_id: 'c1',
      memo: 'leg',
      outflow: 20000,
      inflow: 0,
    });
    expect(snakeSubTxn({ categoryId: null, memo: '', outflowCents: 0, inflowCents: 700 })).toEqual({
      category_id: null,
      memo: null,
      outflow: 0,
      inflow: 7000,
    });
  });
});

describe('split transactions (syscd-app-rlt)', () => {
  test('subtransaction rows map to per-leg splits; activity attributes per leg', () => {
    const src = casaSource();
    src.transactions = [
      {
        ...src.transactions[0],
        id: 't-split',
        category_id: null,
        amount: -30000,
        subtransactions: [
          {
            id: 's1', transaction_id: 't-split', amount: -20000, memo: 'produce', payee_id: null,
            category_id: 'c-academia', transfer_account_id: null, transfer_transaction_id: null, deleted: false,
          },
          {
            id: 's2', transaction_id: 't-split', amount: -10000, memo: null, payee_id: null,
            category_id: 'c-comer-fora', transfer_account_id: null, transfer_transaction_id: null, deleted: false,
          },
        ],
      },
    ];
    const budget = assembleBudget(src);
    const split = budget.transactions.find((t) => t.id === 't-split')!;
    expect(split.splits).toEqual([
      { id: 's1', categoryId: 'c-academia', memo: 'produce', outflow: 2000, inflow: 0 },
      { id: 's2', categoryId: 'c-comer-fora', memo: '', outflow: 1000, inflow: 0 },
    ]);
    // Each leg lands on its own category; the parent (null category) contributes nothing.
    expect(recomputeActivity(budget)['c-academia'][202606]).toBe(-2000);
    expect(recomputeActivity(budget)['c-comer-fora'][202606]).toBe(-1000);
  });
});

// ---------------------------------------------------------------------------
// budget-vyk0: money a deleted category held stays in the identity and keeps a
// row on the plan. The wire keeps the assignment row after a soft delete; only
// the category row disappears.
// ---------------------------------------------------------------------------

describe('budget-vyk0: a category deleted after spending', () => {
  /**
   * Production-shaped: cash is the opening money on the checking account, the
   * card already carries debt, and "Saude" holds R$75,00 spent on the card.
   * Every number is consistent with the account rows, so the identity can be
   * checked to the cent (unlike `casaSource`, whose balances have no opening row).
   */
  const source = (): BudgetSource => ({
    budget: { id: 'b-vyk0', name: 'Casa' },
    currentMonth: 202606,
    groups: [
      { id: 'g-mes', name: 'Mes', sort_order: 0, is_credit_card_payments: false, hidden: false, internal: false, deleted: false, account_id: null },
      { id: 'g-cc', name: 'Credit Card Payments', sort_order: 1, is_credit_card_payments: true, hidden: false, internal: true, deleted: false, account_id: null },
    ],
    categories: [
      catRow({ id: 'c-saude', group_id: 'g-mes', name: 'Saude' }),
      catRow({ id: 'c-nubank', group_id: 'g-cc', name: 'Nubank Cartão' }),
    ],
    accounts: [
      acctRow({ id: 'a-itau', name: 'Itau', cleared_balance: 60596730 }),
      acctRow({ id: 'a-nubank', name: 'Nubank', type: 'creditCard', account_group: 'CREDIT', cleared_balance: -1522400 }),
    ],
    payees: [
      { id: 'p-start', name: 'Starting Balance', transfer_account_id: null, deleted: false },
      { id: 'p-market', name: 'Mercado', transfer_account_id: null, deleted: false },
    ],
    transactions: [
      txnRow({ id: 't-open-cash', account_id: 'a-itau', amount: 60596730, payee_id: 'p-start' }),
      txnRow({ id: 't-open-card', account_id: 'a-nubank', amount: -1447400, payee_id: 'p-start' }),
      txnRow({ id: 't-saude', account_id: 'a-nubank', amount: -75000, payee_id: 'p-market', category_id: 'c-saude' }),
    ],
    assignments: [{ month: '2026-06-01', category_id: 'c-saude', budgeted: 75000 }],
    monthNotes: [],
  });
  /** Soft delete leaves the assignment row behind; the category row is not returned. */
  const deleted = (src: BudgetSource): BudgetSource => ({
    ...src,
    categories: src.categories.filter((c) => c.id !== 'c-saude'),
  });

  test('rebuilds the category the API no longer returns, with its money', () => {
    const budget = assembleBudget(deleted(source()));
    expect(budget.deletedCategories?.map((c) => c.id)).toEqual(['c-saude']);
    expect(budget.deletedCategories?.[0].assigned).toEqual({ 202606: 7500 });
    // Its legs are still its own: they are NOT uncategorized money.
    expect(recomputeActivity(budget)['c-saude']).toEqual({ 202606: -7500 });
  });

  test('does not hand its money back to Ready to Assign, this month or the next', () => {
    const kept = assembleBudget(source());
    const gone = assembleBudget(deleted(source()));
    for (const month of [202606, 202607]) {
      const before = computeBudgetMonth(kept, month);
      const after = computeBudgetMonth(gone, month);
      // 60.596,73 cash - 75,00 assigned, before and after the delete.
      expect(before.readyToAssign).toBe(6052173);
      expect(after.readyToAssign).toBe(before.readyToAssign);
      // The row keeps both the assignment and the spending, so nothing is
      // charged twice and nothing becomes uncategorized money.
      expect(after.uncategorized).toMatchObject({ assigned: 0, activity: 0, available: 0 });
      // The card spending funded the envelope exactly as it did before the delete.
      expect(Object.values(after.payments).map((p) => p.available)).toEqual([7500]);
      expect(Object.values(after.payments).map((p) => p.available)).toEqual(
        Object.values(before.payments).map((p) => p.available),
      );
    }
    // June carries the deleted row's money; July carries what was left of it (0).
    expect(computeBudgetMonth(gone, 202606).orphaned).toMatchObject({ assigned: 7500, activity: -7500, available: 0 });
    expect(computeBudgetMonth(kept, 202606).orphaned).toMatchObject({ assigned: 0, activity: 0, available: 0 });
    expect(computeBudgetMonth(gone, 202607).orphaned).toMatchObject({ assigned: 0, activity: 0, available: 0 });
  });

  test('every cent of the identity still has a row on the plan', () => {
    const budget = assembleBudget(deleted(source()));
    const bm = computeBudgetMonth(budget, 202606);
    const sections = buildPlanSections({
      budget,
      bm,
      filter: 'all',
      person: PERSON_ALL,
      activity: null,
      collapsed: {},
      expandedBundles: {},
      addCatGroup: null,
      addCatBundle: null,
    });
    // Every row the plan renders, bundles expanded, plus the categories the
    // "hidden" section lists, plus the rows the footer adds for money with no
    // category row of its own (the deleted-categories row, an unlinked card).
    const rowIds = sections.flatMap((s) =>
      s.data.flatMap((item) => {
        if (item === null || typeof item !== 'object') return [];
        return 'kind' in item ? item.children.map((c) => c.id) : [item.id];
      }),
    );
    const hiddenIds = budget.categories.filter((c) => c.hidden).map((c) => c.id);
    const moneyRows = planMoneyRows(budget, bm);
    const shown =
      sumFigures(bm, [...rowIds, ...hiddenIds]).available +
      moneyRows.reduce((s, r) => s + r.available, 0);
    // Every payment envelope has a row too: a live category row, or a money row.
    const paymentIdsWithRow = Object.keys(bm.payments).filter(
      (id) => rowIds.includes(id) || moneyRows.some((r) => r.id === id),
    );
    expect(paymentIdsWithRow.sort()).toEqual(Object.keys(bm.payments).sort());
    // "Saude" was deleted holding money it had already spent on the card, so its
    // row keeps the assignment AND the spending. The page shows each automatic
    // row's Available as it stands (YNAB does the same), so the rows must
    // reproduce every term except the credit overspend that backs the card side
    // out of the cash identity — with nothing dropped and nothing counted twice.
    const rendered =
      Object.values(bm.categories).reduce((s, c) => s + c.available + c.creditOverspend, 0) +
      Object.values(bm.payments).reduce((s, p) => s + p.available, 0) +
      bm.orphaned.available +
      bm.uncategorized.available;
    expect(shown).toBe(rendered);
    // The engine's I1 still closes over the cash the plan may assign.
    const envelopes = rendered + bm.uncategorized.creditOverspend;
    const cash = budget.accounts
      .filter((a) => a.onBudget && a.group !== 'CREDIT')
      .reduce((s, a) => s + a.clearedBalance + a.unclearedBalance, 0);
    expect(bm.readyToAssign + envelopes).toBe(cash);
    expect(bm.readyToAssign).toBeLessThanOrEqual(cash);
  });
});

// ---------------------------------------------------------------------------
// budget-vyk0 (C): a card payment envelope that went negative keeps its sign
// and gets a row in the month it happened, instead of showing 0,00.
// ---------------------------------------------------------------------------
describe('budget-vyk0: a negative card envelope keeps its row and its sign', () => {
  /**
   * The production shape: the card has no payment category (no group in the Casa
   * budget carries `is_credit_card_payments`), so its envelope is keyed
   * `card:<accountId>`. Cash pays down R$1.000,00 of old debt while the month
   * funds only the R$75,00 of card spending: the envelope is negative.
…
   */
  const source = (): BudgetSource => ({
    budget: { id: 'b-vyk0c', name: 'Casa' },
    currentMonth: 202606,
    groups: [
      { id: 'g-mes', name: 'Mes', sort_order: 0, is_credit_card_payments: false, hidden: false, internal: false, deleted: false, account_id: null },
    ],
    categories: [catRow({ id: 'c-saude', group_id: 'g-mes', name: 'Saude' })],
    accounts: [
      acctRow({ id: 'a-itau', name: 'Itau', cleared_balance: 60496730 }),
      acctRow({ id: 'a-nubank', name: 'Nubank', type: 'creditCard', account_group: 'CREDIT', cleared_balance: -1347400 }),
    ],
    payees: [
      { id: 'p-start', name: 'Starting Balance', transfer_account_id: null, deleted: false },
      { id: 'p-market', name: 'Mercado', transfer_account_id: null, deleted: false },
      { id: 'p-transfer', name: 'Transfer : Itau', transfer_account_id: 'a-itau', deleted: false },
    ],
    transactions: [
      txnRow({ id: 't-open-cash', account_id: 'a-itau', amount: 60596730, payee_id: 'p-start' }),
      txnRow({ id: 't-open-card', account_id: 'a-nubank', amount: -1447400, payee_id: 'p-start' }),
      txnRow({ id: 't-saude', account_id: 'a-nubank', amount: -75000, payee_id: 'p-market', category_id: 'c-saude' }),
      txnRow({ id: 't-pay-cash', account_id: 'a-itau', amount: -100000, payee_id: 'p-transfer', transfer_account_id: 'a-nubank' }),
      txnRow({ id: 't-pay-card', account_id: 'a-nubank', amount: 100000, payee_id: 'p-transfer', transfer_account_id: 'a-itau' }),
    ],
    assignments: [{ month: '2026-06-01', category_id: 'c-saude', budgeted: 75000 }],
    monthNotes: [],
  });

  test('shows the negative Available where it happened and keeps the identity', () => {
    const budget = assembleBudget(source());
    const bm = computeBudgetMonth(budget, 202606);
    const key = 'card:a-nubank';
    // R$75,00 funded by this month's card spending, R$1.000,00 paid from cash;
    // the debt is the opening R$1.447,40 plus the R$75,00 minus the payment.
    expect(bm.payments[key]).toMatchObject({ funded: 7500, payments: 10000, available: -2500, debt: 142240 });
    // The page owes that envelope a row, and the row keeps the sign.
    expect(planMoneyRows(budget, bm)).toContainEqual({
      id: key,
      name: 'Nubank',
      assigned: 0,
      activity: -2500,
      available: -2500,
    });
    const cash = budget.accounts
      .filter((a) => a.onBudget && a.group !== 'CREDIT')
      .reduce((s, a) => s + a.clearedBalance + a.unclearedBalance, 0);
    const shown =
      sumFigures(bm, budget.categories.map((c) => c.id)).available +
      planMoneyRows(budget, bm).reduce((s, r) => s + r.available, 0);
    expect(bm.readyToAssign + shown).toBe(cash);
  });
});

// ---------------------------------------------------------------------------
// budget-vyk0 (N5): a card's payment category that was deleted before the API
// refused it. The Plan's read asks for soft-deleted rows (`include_deleted`), so
// the wire still carries that row's name and group — which is what tells the
// engine which card the deleted category paid.
// ---------------------------------------------------------------------------

describe('budget-vyk0 (N5): a card payment category deleted before the API refused it', () => {
  const source = (): BudgetSource => ({
    budget: { id: 'b-n5', name: 'Casa' },
    currentMonth: 202606,
    groups: [
      { id: 'g-mes', name: 'Mes', sort_order: 0, is_credit_card_payments: false, hidden: false, internal: false, deleted: false, account_id: null },
      { id: 'g-cc', name: 'Credit Card Payments', sort_order: 1, is_credit_card_payments: true, hidden: false, internal: true, deleted: false, account_id: null },
    ],
    categories: [
      // Soft-deleted, and returned as such: name and group intact.
      catRow({ id: 'c-nubank', group_id: 'g-cc', name: 'Nubank Cartão', deleted: true }),
      catRow({ id: 'c-mercado', group_id: 'g-mes', name: 'Mercado' }),
    ],
    accounts: [
      acctRow({ id: 'a-itau', name: 'Itau', cleared_balance: 0 }),
      acctRow({ id: 'a-nubank', name: 'Nubank', type: 'creditCard', account_group: 'CREDIT', cleared_balance: 0 }),
    ],
    payees: [
      { id: 'p-start', name: 'Starting Balance', transfer_account_id: null, deleted: false },
      { id: 'p-market', name: 'Mercado', transfer_account_id: null, deleted: false },
    ],
    transactions: [
      txnRow({ id: 't-open-cash', account_id: 'a-itau', amount: 1000000, payee_id: 'p-start' }),
      txnRow({ id: 't-mercado', account_id: 'a-nubank', amount: -50000, payee_id: 'p-market', category_id: 'c-mercado' }),
    ],
    assignments: [
      { month: '2026-06-01', category_id: 'c-nubank', budgeted: 60000 },
      { month: '2026-06-01', category_id: 'c-mercado', budgeted: 50000 },
    ],
    monthNotes: [],
  });

  test('keeps its name and group, so its money stays on the card and not on the deleted row', () => {
    const budget = assembleBudget(source());
    expect(budget.categories.map((c) => c.id)).toEqual(['c-mercado']);
    const gone = budget.deletedCategories ?? [];
    expect(gone.map((c) => [c.id, c.name, c.groupId])).toEqual([['c-nubank', 'Nubank Cartão', 'g-cc']]);

    const bm = computeBudgetMonth(budget, 202606);
    // One envelope, keyed by the (deleted) payment category and reported under the
    // card: R$60,00 assigned + R$50,00 funded = R$110,00, debt R$50,00.
    expect(bm.payments['c-nubank']).toMatchObject({
      assigned: 6000,
      funded: 5000,
      available: 11000,
      debt: 5000,
      underfunded: 0,
    });
    expect(bm.orphaned).toMatchObject({ assigned: 0, activity: 0, available: 0 });
    expect(bm.readyToAssign).toBe(100_000 - 6_000 - 5_000);
  });
});
