/**
 * Tests for the pure mapping (`./map`): the wire -> local-row rules that must
 * not drift. The fixture is shaped like the production API's answers, not the
 * database, so every assertion is about what the API serves.
 */
import { describe, expect, test } from 'bun:test';

import {
  buildPlan,
  isStoredTransaction,
  monthKey,
  monthToDate,
  stableUuid,
  targetAmountCents,
  type ImportPlan,
  type PreparedTable,
} from './map';
import type { ProdSnapshot } from './source';

const BUDGET_ID = 'b35979ff-cce2-4226-9d70-bfc8b45bf1ec';
const OWNER_ID = 'b51bdaf3-8f9c-4f32-a1e3-b505e9caaa19';
const MEMBER_ID = '869b0fe0-865a-4a96-a4c8-9a00395b226c';
const GROUP_ID = '11111111-1111-1111-1111-111111111111';
const BUNDLE_ID = '22222222-2222-2222-2222-222222222222';
const CATEGORY_ID = '33333333-3333-3333-3333-333333333333';
const ACCOUNT_ID = '44444444-4444-4444-4444-444444444444';
const PAYEE_ID = '55555555-5555-5555-5555-555555555555';
/** The local dev user the API resolves to when auth is off. */
const DEV_USER_ID = '2a384fca-40c7-4781-bef1-79c1b59deb1d';
const TRANSFER_PAYEE_ID = '66666666-6666-6666-6666-666666666666';
const CONNECTION_ID = '77777777-7777-7777-7777-777777777777';
const SPLIT_TXN_ID = '88888888-8888-8888-8888-888888888888';
const SIMPLE_TXN_ID = '99999999-9999-9999-9999-999999999999';
const UNREFERENCED_CONNECTION_ID = 'ffffffff-ffff-ffff-ffff-ffffffffffff';

const avatar = (seed: string) => ({ seed, image_version: null });

const STORED_TXN_BASE = {
  account_id: ACCOUNT_ID,
  payee_id: null,
  payee_name: null,
  category_id: CATEGORY_ID,
  memo: null,
  cleared: 'uncleared' as const,
  approved: false,
  flag_color: '' as const,
  flag_name: '',
  transfer_account_id: null,
  transfer_transaction_id: null,
  matched_transaction_id: null,
  import_id: null,
  import_payee_name: null,
  import_payee_name_original: null,
  debt_transaction_type: null,
  repeat: '',
  repeat_rule_id: null,
  occurrence_date: null,
  upcoming: false,
  deleted: false,
};

function snapshot(overrides: Partial<ProdSnapshot> = {}): ProdSnapshot {
  const base: ProdSnapshot = {
    budget: {
      id: BUDGET_ID,
      name: 'Casa',
      archived_at: null,
      is_owner: true,
      owner: { user_id: OWNER_ID, name: 'Yuri Freire', email: 'yurifl03@gmail.com', avatar: avatar(OWNER_ID) },
      member_count: 2,
      revision: 41,
    },
    members: [
      {
        user_id: OWNER_ID,
        email: 'yurifl03@gmail.com',
        name: 'Yuri Freire',
        avatar: avatar(OWNER_ID),
        is_owner: true,
        is_me: true,
        pending: false,
      },
      {
        user_id: MEMBER_ID,
        email: 'gaabs_nascimento@hotmail.com',
        name: 'Gabriele',
        avatar: avatar(MEMBER_ID),
        is_owner: false,
        is_me: false,
        pending: false,
      },
    ],
    groups: [
      {
        id: GROUP_ID,
        name: 'Gastos fixos',
        sort_order: 0,
        is_credit_card_payments: false,
        hidden: false,
        internal: false,
        deleted: false,
        account_id: null,
      },
    ],
    bundles: [{ id: BUNDLE_ID, group_id: GROUP_ID, name: 'Casa' }],
    categories: [
      {
        id: CATEGORY_ID,
        group_id: GROUP_ID,
        name: 'Aluguel',
        sort_order: 0,
        note: null,
        hidden: false,
        internal: false,
        deleted: false,
        goal_type: 'MF',
        goal_needs_whole_amount: false,
        goal_day: null,
        goal_cadence: 1,
        goal_cadence_frequency: 1,
        goal_creation_month: '2026-01-01',
        goal_target: 1500000,
        goal_target_date: null,
        goal_snoozed_at: null,
        user_id: null,
        bundle_id: BUNDLE_ID,
        account_id: null,
      },
    ],
    targets: [
      {
        budget_id: BUDGET_ID,
        category_id: CATEGORY_ID,
        kind: 'monthly',
        amount: 1500005,
        snooze_month: null,
        config: {},
      },
    ],
    accounts: [
      {
        id: ACCOUNT_ID,
        name: 'Nubank conta',
        type: 'checking',
        account_group: 'CASH',
        on_budget: true,
        closed: false,
        note: null,
        cleared_balance: 100560,
        uncleared_balance: 0,
        settled_balance: 100560,
        transfer_payee_id: TRANSFER_PAYEE_ID,
        direct_import_linked: true,
        direct_import_in_error: false,
        connection_id: CONNECTION_ID,
        external_account_id: 'ext-1',
        institution: 'Nubank',
        user_id: null,
        currency: 'BRL',
        last_reconciled_at: null,
        debt_interest_rates: null,
        debt_minimum_payments: null,
        debt_escrow_amounts: null,
        sort_order: 0,
        deleted: false,
      },
    ],
    payees: [
      {
        id: PAYEE_ID,
        name: 'Imobiliaria',
        transfer_account_id: null,
        deleted: false,
        hidden: false,
        categorization_mode: 'auto',
        default_category_id: CATEGORY_ID,
        rename_match_type: 'contains',
        rename_condition: 'IMOBILIARIA',
        rename_rules: [
          {
            id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
            payee_id: PAYEE_ID,
            match_type: 'contains',
            condition: 'IMOBILIARIA',
            created_at: '2026-01-02T00:00:00.000Z',
          },
          {
            id: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
            payee_id: PAYEE_ID,
            match_type: 'starts_with',
            condition: 'IMOB',
            created_at: '2026-01-03T00:00:00.000Z',
          },
        ],
        transaction_count: 4,
        last_used_date: '2026-11-02',
        inferred_category_id: CATEGORY_ID,
        inferred_category_name: 'Aluguel',
        transfer_rule: null,
        transfer_rule_account_id: null,
      },
      {
        id: TRANSFER_PAYEE_ID,
        name: 'Transfer : Nubank conta',
        transfer_account_id: ACCOUNT_ID,
        deleted: false,
        hidden: false,
        categorization_mode: 'auto',
        default_category_id: null,
        rename_match_type: null,
        rename_condition: null,
        transaction_count: 0,
        last_used_date: null,
        inferred_category_id: null,
        inferred_category_name: null,
        transfer_rule: null,
        transfer_rule_account_id: null,
      },
    ],
    transactions: [
      {
        ...STORED_TXN_BASE,
        id: SPLIT_TXN_ID,
        date: '2026-11-02',
        amount: -300000,
        payee_id: PAYEE_ID,
        payee_name: 'Imobiliaria',
        category_id: null,
        cleared: 'cleared',
        approved: true,
        subtransactions: [
          {
            id: 'cccccccc-cccc-cccc-cccc-cccccccccccc',
            transaction_id: SPLIT_TXN_ID,
            amount: -200000,
            memo: 'aluguel',
            payee_id: PAYEE_ID,
            category_id: CATEGORY_ID,
            transfer_account_id: null,
            transfer_transaction_id: null,
            deleted: false,
          },
          {
            id: 'dddddddd-dddd-dddd-dddd-dddddddddddd',
            transaction_id: SPLIT_TXN_ID,
            amount: -100000,
            memo: 'condominio',
            payee_id: PAYEE_ID,
            category_id: CATEGORY_ID,
            transfer_account_id: null,
            transfer_transaction_id: null,
            deleted: false,
          },
        ],
      },
      {
        ...STORED_TXN_BASE,
        id: SIMPLE_TXN_ID,
        date: '2026-11-03',
        amount: -50000,
        flag_color: 'red',
        flag_name: 'Pagar',
        import_id: 'imp-1',
        import_payee_name: 'PIX ENVIADO',
        import_payee_name_original: 'PIX ENVIADO',
        subtransactions: [],
      },
      {
        // Derived, never stored: a card installment the bank has not billed.
        ...STORED_TXN_BASE,
        id: `installment:${SIMPLE_TXN_ID}:2`,
        date: '2026-12-03',
        amount: -50000,
        upcoming: true,
        installment: { number: 2, total: 3 },
      },
    ],
    assignments: [{ month: '2026-11-01', category_id: CATEGORY_ID, budgeted: -300000 }],
    repeatRules: [
      {
        id: 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee',
        account_id: ACCOUNT_ID,
        payee_id: PAYEE_ID,
        category_id: CATEGORY_ID,
        memo: null,
        amount: -150000,
        frequency: 'monthly',
        next_due_date: '2026-12-05',
        month_last_day: false,
        deleted: false,
      },
    ],
    monthNotes: [{ month: '2026-11-01', note: 'mes apertado' }],
    categoryNotes: [{ category_id: CATEGORY_ID, note: 'subiu', month: '2026-11-01' }],
    connections: [
      {
        id: CONNECTION_ID,
        provider: 'pluggy',
        external_id: 'item-1',
        client_user_id: 'client-1',
        status: 'connected',
        status_message: null,
        environment: 'production',
        key_source: 'shared',
        institution: 'Nubank',
        last_synced_at: '2026-11-27T10:00:00.000Z',
        sync_window_days: null,
        linked_by: { user_id: MEMBER_ID, name: 'Gabriele', email: 'gaabs_nascimento@hotmail.com', avatar: avatar(MEMBER_ID) },
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-11-27T10:00:00.000Z',
      },
      {
        // Not referenced by any account of this budget: must not be copied.
        id: UNREFERENCED_CONNECTION_ID,
        provider: 'pluggy',
        external_id: 'item-2',
        client_user_id: null,
        status: 'connected',
        status_message: null,
        environment: 'production',
        key_source: 'own',
        institution: 'Itau',
        last_synced_at: null,
        sync_window_days: null,
        linked_by: null,
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-01T00:00:00.000Z',
      },
    ],
    imports: [
      {
        transaction_id: SIMPLE_TXN_ID,
        provider: 'pluggy',
        bank_transaction_id: 'bank-1',
        connection_id: CONNECTION_ID,
        bank_name: 'Itau',
        state: 'edited',
        last_synced_payload: { amount: -50000 },
        raw: { description: 'PIX ENVIADO', creditCardMetadata: { installmentNumber: 1, totalInstallments: 3 } },
        raw_received_at: '2026-11-03T12:00:00.000Z',
        updated_at: '2026-11-03T12:00:00.000Z',
      },
    ],
  };
  return { ...base, ...overrides };
}

const table = (plan: ImportPlan, name: string): PreparedTable => {
  const found = plan.tables.find((t) => t.table === name);
  if (!found) throw new Error(`no ${name} table in the plan`);
  return found;
};

const ids = (plan: ImportPlan, name: string) => table(plan, name).rows.map((r) => r.id);

describe('money and month conversions', () => {
  test('targets convert milliunits to whole cents (rounding, not truncating)', () => {
    expect(targetAmountCents(1500000)).toBe(150000);
    expect(targetAmountCents(1500005)).toBe(150001);
    // Half a cent rounds up (Math.round), never truncates toward zero.
    expect(targetAmountCents(-1500005)).toBe(-150000);
    expect(targetAmountCents(4)).toBe(0);
  });

  test('month keys round-trip first-of-month dates', () => {
    expect(monthKey('2026-11-01')).toBe(202611);
    expect(monthToDate(202611)).toBe('2026-11-01');
    expect(monthToDate(monthKey('2026-01-15'))).toBe('2026-01-01');
  });
});

describe('stableUuid', () => {
  test('is deterministic, distinct per part, and uuid-shaped', () => {
    const a = stableUuid('assignment', BUDGET_ID, '2026-11-01', CATEGORY_ID);
    expect(a).toBe(stableUuid('assignment', BUDGET_ID, '2026-11-01', CATEGORY_ID));
    expect(a).not.toBe(stableUuid('assignment', BUDGET_ID, '2026-12-01', CATEGORY_ID));
    expect(a).not.toBe(stableUuid('target', BUDGET_ID, CATEGORY_ID));
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  });
});

describe('isStoredTransaction', () => {
  test('keeps stored rows and drops derived installment rows', () => {
    expect(snapshot().transactions.filter(isStoredTransaction).map((t) => t.id)).toEqual([SPLIT_TXN_ID, SIMPLE_TXN_ID]);
  });
});

describe('buildPlan', () => {
  test('copies one users row per referenced user, in members order', () => {
    const plan = buildPlan(snapshot());
    expect(plan.users.map((u) => u.id)).toEqual([OWNER_ID, MEMBER_ID]);
    expect(plan.users[1]).toMatchObject({ name: 'Gabriele', email: 'gaabs_nascimento@hotmail.com' });
  });

  test('budgets row carries the owner id, name, archive state and production revision', () => {
    const plan = buildPlan(snapshot());
    expect(table(plan, 'budgets').rows).toEqual([
      { id: BUDGET_ID, name: 'Casa', owner_user_id: OWNER_ID, archived_at: null, revision: 41 },
    ]);
    expect(plan.budgetRevision).toBe(41);
  });

  test('every planned row is scoped to the budget, except the budgets row itself', () => {
    const plan = buildPlan(snapshot());
    for (const t of plan.tables) {
      // `connections` is scoped by user, not by budget.
      if (t.table === 'budgets' || t.table === 'connections') continue;
      for (const row of t.rows) expect(row.budget_id).toBe(BUDGET_ID);
    }
  });

  test('assignments and targets get deterministic ids so a second run is a no-op', () => {
    const first = buildPlan(snapshot());
    const second = buildPlan(snapshot());
    expect(ids(first, 'assignments')).toEqual(ids(second, 'assignments'));
    expect(ids(first, 'category_targets')).toEqual(ids(second, 'category_targets'));
    expect(ids(first, 'assignments')[0]).toBe(stableUuid('assignment', BUDGET_ID, '2026-11-01', CATEGORY_ID));
    expect(ids(first, 'category_targets')[0]).toBe(stableUuid('target', BUDGET_ID, CATEGORY_ID));
  });

  test('a category target stores whole cents, not the milliunit wire amount', () => {
    const plan = buildPlan(snapshot());
    expect(table(plan, 'category_targets').rows[0]).toMatchObject({ amount_cents: 150001, kind: 'monthly' });
  });

  test('stored transactions are copied without derived installment rows, legacy fields kept', () => {
    const plan = buildPlan(snapshot());
    const rows = table(plan, 'transactions').rows;
    expect(rows.map((r) => r.id)).toEqual([SPLIT_TXN_ID, SIMPLE_TXN_ID]);
    expect(rows[1]).toMatchObject({
      import_id: 'imp-1',
      import_payee_name: 'PIX ENVIADO',
      flag_color: 'red',
      flag_name: 'Pagar',
      cleared: 'uncleared',
      upcoming: false,
      deleted: false,
    });
    expect(rows[0]).not.toHaveProperty('payee_name');
    expect(rows[0]).not.toHaveProperty('subtransactions');
    expect(rows[0]).not.toHaveProperty('installment');
  });

  test('split legs become subtransactions of their stored parent', () => {
    const plan = buildPlan(snapshot());
    const rows = table(plan, 'subtransactions').rows;
    expect(rows.map((r) => r.transaction_id)).toEqual([SPLIT_TXN_ID, SPLIT_TXN_ID]);
    expect(rows.reduce((sum, r) => sum + Number(r.amount), 0)).toBe(-300000);
  });

  test('split legs hanging off a derived installment row never appear', () => {
    const derivedSplitId = 'eeeeeeee-0000-0000-0000-000000000000';
    const transactions = snapshot().transactions.map((t) =>
      'installment' in t
        ? {
            ...t,
            subtransactions: [
              {
                id: derivedSplitId,
                transaction_id: t.id,
                amount: -50000,
                memo: null,
                payee_id: null,
                category_id: CATEGORY_ID,
                transfer_account_id: null,
                transfer_transaction_id: null,
                deleted: false,
              },
            ],
          }
        : t,
    );
    expect(ids(buildPlan(snapshot({ transactions })), 'subtransactions')).not.toContain(derivedSplitId);
  });

  test('payee renaming rules are copied in order, without the identity seq', () => {
    const plan = buildPlan(snapshot());
    const rows = table(plan, 'payee_renaming_rules').rows;
    expect(rows.map((r) => r.condition)).toEqual(['IMOBILIARIA', 'IMOB']);
    expect(rows[1]).toMatchObject({ payee_id: PAYEE_ID, match_type: 'starts_with', created_at: '2026-01-03T00:00:00.000Z' });
    for (const row of rows) expect(row).not.toHaveProperty('seq');
  });

  test('payee columns mirror the first rule and keep the transfer account link', () => {
    const plan = buildPlan(snapshot());
    const rows = table(plan, 'payees').rows;
    expect(rows[0]).toMatchObject({ rename_match_type: 'contains', rename_condition: 'IMOBILIARIA', default_category_id: CATEGORY_ID });
    expect(rows[1]).toMatchObject({ transfer_account_id: ACCOUNT_ID, name: 'Transfer : Nubank conta' });
  });

  test('only the connections an account of this budget points at are copied', () => {
    const plan = buildPlan(snapshot());
    const rows = table(plan, 'connections').rows;
    expect(rows.map((r) => r.id)).toEqual([CONNECTION_ID]);
    expect(rows[0]).toMatchObject({ user_id: MEMBER_ID, provider: 'pluggy', external_id: 'item-1' });
  });

  test('a connection with no linked_by falls back to the budget owner', () => {
    const connections = snapshot().connections.map((c) => ({ ...c, linked_by: null }));
    expect(table(buildPlan(snapshot({ connections })), 'connections').rows[0].user_id).toBe(OWNER_ID);
  });

  test('notes carry their month', () => {
    const plan = buildPlan(snapshot());
    expect(table(plan, 'category_notes').rows[0]).toEqual({
      budget_id: BUDGET_ID,
      category_id: CATEGORY_ID,
      month: '2026-11-01',
      note: 'subiu',
    });
    expect(table(plan, 'month_notes').rows[0]).toEqual({ budget_id: BUDGET_ID, month: '2026-11-01', note: 'mes apertado' });
  });

  test('repeat rules keep their payee, category and account links', () => {
    const plan = buildPlan(snapshot());
    expect(table(plan, 'txn_repeat_rules').rows[0]).toMatchObject({
      account_id: ACCOUNT_ID,
      payee_id: PAYEE_ID,
      category_id: CATEGORY_ID,
      amount: -150000,
      frequency: 'monthly',
    });
  });

  test('plan order is parent-first: rules before transactions, groups before categories', () => {
    const order = buildPlan(snapshot()).tables.map((t) => t.table);
    expect(order.indexOf('budgets')).toBeLessThan(order.indexOf('accounts'));
    expect(order.indexOf('category_groups')).toBeLessThan(order.indexOf('category_bundles'));
    expect(order.indexOf('category_bundles')).toBeLessThan(order.indexOf('categories'));
    expect(order.indexOf('accounts')).toBeLessThan(order.indexOf('payees'));
    expect(order.indexOf('payees')).toBeLessThan(order.indexOf('payee_renaming_rules'));
    expect(order.indexOf('txn_repeat_rules')).toBeLessThan(order.indexOf('transactions'));
    expect(order.indexOf('transactions')).toBeLessThan(order.indexOf('subtransactions'));
    expect(order.indexOf('categories')).toBeLessThan(order.indexOf('category_targets'));
  });

  test('a budget whose owner the list does not expose is rejected, not guessed', () => {
    expect(() => buildPlan(snapshot({ budget: { ...snapshot().budget, owner: null } }))).toThrow(/no owner/);
  });

  test('a reference to a row the API did not serve is nulled, or the row dropped when NOT NULL, and reported', () => {
    const gone = 'deadbeef-0000-0000-0000-000000000000';
    const orphanCategory = { ...STORED_TXN_BASE, id: 'aaaaaaaa-0000-0000-0000-000000000001', date: '2026-11-02', amount: -1000, category_id: gone };
    const orphanAccount = { ...STORED_TXN_BASE, id: 'aaaaaaaa-0000-0000-0000-000000000002', date: '2026-11-03', amount: -2000, account_id: gone };
    const plan = buildPlan(snapshot({ transactions: [...snapshot().transactions, orphanCategory, orphanAccount] }));
    const rows = table(plan, 'transactions').rows;

    expect(rows.some((r) => r.id === orphanAccount.id)).toBe(false);
    expect(rows.find((r) => r.id === orphanCategory.id)?.category_id).toBeNull();
    expect(plan.drops).toEqual([
      { table: 'transactions', column: 'account_id', nulled: 0, dropped: 1 },
      { table: 'transactions', column: 'category_id', nulled: 1, dropped: 0 },
    ]);
  });

  test('a bank connection is copied disabled, whatever production says', () => {
    const plan = buildPlan(snapshot());
    expect(table(plan, 'connections').rows[0]).toMatchObject({
      id: CONNECTION_ID,
      provider: 'pluggy',
      external_id: 'item-1',
      status: 'disconnected',
      paused_from: null,
    });
    // The disabled state carries the reason, so the local UI shows why sync is off.
    expect(String(table(plan, 'connections').rows[0].status_message)).toMatch(/disabled/i);
  });

  test('the provider record of an imported row is carried, with `edited` blocking the sync', () => {
    const plan = buildPlan(snapshot());
    expect(table(plan, 'connection_transactions').rows).toEqual([
      {
        transaction_id: SIMPLE_TXN_ID,
        budget_id: BUDGET_ID,
        provider: 'pluggy',
        external_transaction_id: 'bank-1',
        bank_text: 'PIX ENVIADO',
        last_synced_payload: JSON.stringify({ amount: -50000 }),
        raw_payload: JSON.stringify({
          description: 'PIX ENVIADO',
          creditCardMetadata: { installmentNumber: 1, totalInstallments: 3 },
        }),
        raw_received_at: '2026-11-03T12:00:00.000Z',
        blocked: true,
        updated_at: '2026-11-03T12:00:00.000Z',
      },
    ]);
  });

  test('a local-only member is added to the copy, and never replaces production members', () => {
    const plan = buildPlan(snapshot(), { extraMemberIds: [OWNER_ID, DEV_USER_ID] });
    expect(table(plan, 'budget_members').rows.map((r) => r.user_id)).toEqual([OWNER_ID, MEMBER_ID, DEV_USER_ID]);
    expect(plan.localMemberIds).toEqual([DEV_USER_ID]);
  });
});
